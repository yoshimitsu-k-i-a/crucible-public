import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { PassThrough } from 'node:stream';
import type { ChildProcess, spawn } from 'node:child_process';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { reverifyTrial } from '../../../src/verification/blind/blind-engine.js';
import { buildAuditBundle } from '../../../src/verification/review/bundle-builder.js';
import { DEFAULT_CONFIG, loadConfig, normalizeWinPath } from '../../../src/config.js';
import { formatForgeDigest, MAX_FORGE_DIGEST_LINES, runForgeTask } from '../../../src/execution/forge/forge.js';
import { invokeAgyRunner, invokeAgySurgeon, parseAgyStreamJson } from '../../../src/execution/runners/agy-runner.js';
import { invokeClaudeRunner, parseClaudeJsonOutput } from '../../../src/execution/runners/claude-runner.js';
import { invokeCodexRunner, parseCodexJsonl } from '../../../src/execution/runners/codex-runner.js';
import { AUDIT_JSON_SCHEMA } from '../../../src/execution/runners/process-runner.js';
import { MAX_OVERVIEW_LINES, OVERVIEW_FILE_NAME, renderOverviewMarkdown, RUNTIME_OVERVIEW_REL_PATH, updateTaskOverview } from '../../../src/infrastructure/database/state-snapshot.js';
import { withStateDb } from '../../../src/infrastructure/database/state-db.js';
import type { CrucibleConfig } from '../../../src/types.js';
import {
  backfillLifecycleFromGit,
  collectWorkspaceConversationUsage,
  computeCostReport,
  computeUsageCostUsd,
  COST_REPORT_REL_PATH,
  DEFAULT_USD_TO_JPY,
  extractSpecFeature,
  findAgyTranscriptPath,
  importConversationUsage,
  readAgyTranscriptUsage,
  readLedgerEntries,
  recordUsageEntry,
  renderCostReportMarkdown,
  resolveAgyBrainDir,
  resolveAgyBrainDirs,
  resolveAgySettingsPath,
  resolveBilling,
  resolveCrucibleRuntimeMeta,
  resolveModelRate,
  RUNTIME_COST_REPORT_REL_PATH,
  syncWorkspaceConversationUsage,
} from '../../../src/observability/cost/usage-cost.js';
import { acceptWorktree, discardWorktree, runGit, startWorktree } from '../../../src/execution/worktree/worktree.js';
import { computeWorkspaceStatus, parseOverviewLoc } from '../../../vscode-extension/src/extension.js';
import { cleanupTempDirs, createUsageCostTempRepoFactory, REPO_ROOT } from '../../helpers/git-repo-fixture.js';

const tempDirs: string[] = [];
const usageCostRepoFactory = createUsageCostTempRepoFactory();
const initTempGitRepo = () => usageCostRepoFactory.initTempGitRepo(tempDirs);

function makeTempDir(prefix = 'crucible-cost-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createFakeSpawn(handler: (cmd: string, args: string[], opts: Record<string, unknown>, stdinData: string) => { code: number; stdout: string; stderr?: string }): typeof spawn {
  return ((cmd: string, args: string[], opts: Record<string, unknown>) => {
    const child = new EventEmitter() as unknown as ChildProcess & { stdin: PassThrough; stdout: PassThrough; stderr: PassThrough; exitCode: number | null; kill: () => boolean; unref: () => void };
    child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.exitCode = null;
    child.kill = () => true; child.unref = () => {};
    let stdinBuf = '';
    child.stdin.on('data', (c) => { stdinBuf += c.toString('utf8'); });
    child.stdin.on('finish', () => {
      const res = handler(cmd, args, opts, stdinBuf);
      queueMicrotask(() => {
        if (res.stdout) child.stdout.write(res.stdout);
        if (res.stderr) child.stderr.write(res.stderr);
        child.stdout.end(); child.stderr.end();
        child.exitCode = res.code;
        child.emit('close', res.code);
      });
    });
    return child;
  }) as unknown as typeof spawn;
}

function writeTranscript(brainDir: string, convId: string, rows: Array<Record<string, unknown>>): void {
  const p = path.join(brainDir, convId, '.system_generated', 'logs', 'transcript.jsonl');
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`, 'utf8');
}

afterEach(() => cleanupTempDirs(tempDirs));
afterAll(() => usageCostRepoFactory.dispose());

describe('Cost Config & Billing Resolution', () => {
  it('validates cost config strictly and resolves subscription vs api billing accurately', () => {
    const dir = makeTempDir();
    const cfgPath = path.join(dir, 'crucible.config.json');
    expect(loadConfig(dir).cost).toBeUndefined();

    fs.writeFileSync(cfgPath, JSON.stringify({
      cost: {
        usdToJpy: 150,
        dailySubscriptionBudgetJpy: 0,
        providerBilling: { agy: 'subscription', codex: 'auto', claude: 'api' },
        modelRates: { 'custom-model': { inputPer1M: 1, cachedInputPer1M: 0.1, cacheWritePer1M: 1.5, outputPer1M: 4 } },
      },
    }));
    const valid = loadConfig(dir);
    expect(valid.cost?.usdToJpy).toBe(150);
    expect(valid.cost?.dailySubscriptionBudgetJpy).toBe(0);

    const missingSettings = path.join(dir, 'missing-settings.json');
    const geminiSettings = path.join(dir, 'gemini-settings.json');
    fs.writeFileSync(geminiSettings, JSON.stringify({ modelProvider: 'gemini' }));
    const tempHome = makeTempDir('crucible-agy-home-');
    const homeSettings = path.join(tempHome, '.gemini', 'antigravity-cli', 'settings.json');
    fs.mkdirSync(path.dirname(homeSettings), { recursive: true });
    fs.writeFileSync(homeSettings, JSON.stringify({ modelProvider: 'gemini' }));

    // resolveAgySettingsPath precedence: explicit > CRUCIBLE_AGY_SETTINGS_PATH > USERPROFILE/HOME
    expect(resolveAgySettingsPath({ CRUCIBLE_AGY_SETTINGS_PATH: geminiSettings, USERPROFILE: tempHome, HOME: tempHome }, `  ${missingSettings}  `)).toBe(normalizeWinPath(missingSettings));
    expect(resolveAgySettingsPath({ CRUCIBLE_AGY_SETTINGS_PATH: ` ${geminiSettings} `, USERPROFILE: tempHome }, '   ')).toBe(normalizeWinPath(geminiSettings));
    expect(resolveAgySettingsPath({ USERPROFILE: tempHome })).toBe(path.join(normalizeWinPath(tempHome), '.gemini', 'antigravity-cli', 'settings.json'));
    expect(resolveAgySettingsPath({ HOME: tempHome })).toBe(path.join(normalizeWinPath(tempHome), '.gemini', 'antigravity-cli', 'settings.json'));

    // Explicit overrides & codex/claude billing
    expect(resolveBilling('agy', valid, { GEMINI_API_KEY: 'sk-ignored', CRUCIBLE_AGY_SETTINGS_PATH: geminiSettings })).toBe('subscription');
    expect(resolveBilling('agy', valid, { GEMINI_API_KEY: 'sk-ignored' }, geminiSettings)).toBe('subscription');
    const explicitApiCfg: CrucibleConfig = { ...DEFAULT_CONFIG, cost: { providerBilling: { agy: 'api' } } };
    expect(resolveBilling('agy', explicitApiCfg, {}, missingSettings)).toBe('api');
    expect(resolveBilling('claude', valid, {})).toBe('api');
    expect(resolveBilling('claude', undefined, { ANTHROPIC_API_KEY: 'ak-live' })).toBe('api');
    expect(resolveBilling('codex', valid, {})).toBe('subscription');
    expect(resolveBilling('codex', valid, { OPENAI_API_KEY: 'sk-live' })).toBe('api');

    // Auto mode for agy across undefined config and explicit 'auto'
    const autoCfg: CrucibleConfig = { ...DEFAULT_CONFIG, cost: { providerBilling: { agy: 'auto' } } };
    const badSettingsCases = ['{}', '{"modelProvider":""}', '{"modelProvider":"vertex"}', '{"modelProvider":"GEMINI"}', '[]', '{bad'];
    for (const cfg of [undefined, autoCfg]) {
      expect(resolveBilling('agy', cfg, { GEMINI_API_KEY: 'AIza-live' }, missingSettings)).toBe('subscription');
      expect(resolveBilling('agy', cfg, { GOOGLE_API_KEY: 'g-live' }, missingSettings)).toBe('subscription');
      expect(resolveBilling('agy', cfg, { GEMINI_API_KEY: 'AIza-live' }, dir)).toBe('subscription');
      badSettingsCases.forEach((raw, idx) => {
        const p = path.join(dir, `bad-${idx}.json`);
        fs.writeFileSync(p, raw);
        expect(resolveBilling('agy', cfg, { GEMINI_API_KEY: 'AIza-live' }, p)).toBe('subscription');
      });
      for (const env of [{}, { GEMINI_API_KEY: '   ' }, { GOOGLE_API_KEY: 'g-live' }] as NodeJS.ProcessEnv[]) {
        expect(resolveBilling('agy', cfg, env, geminiSettings)).toBe('subscription');
      }
      expect(resolveBilling('agy', cfg, { GEMINI_API_KEY: 'AIza-live' }, geminiSettings)).toBe('api');
      expect(resolveBilling('agy', cfg, { GEMINI_API_KEY: 'AIza-live', CRUCIBLE_AGY_SETTINGS_PATH: geminiSettings })).toBe('api');
      expect(resolveBilling('agy', cfg, { GEMINI_API_KEY: 'AIza-live', USERPROFILE: tempHome })).toBe('api');
      expect(resolveBilling('agy', cfg, { GEMINI_API_KEY: 'AIza-live', HOME: tempHome })).toBe('api');
    }

    // End-to-end persistence in recordUsageEntry and collectWorkspaceConversationUsage
    const repo = makeTempDir('crucible-agy-bill-repo-');
    const brainDir = makeTempDir('crucible-agy-bill-brain-');
    writeTranscript(brainDir, 'billing-conv', [
      { step_index: 0, type: 'USER_INPUT', content: `Work in ${repo}` },
      { step_index: 1, type: 'PLANNER_RESPONSE', model: 'gemini-pro-orchestrator', input_tokens: 100, cache_read_tokens: 0, output_tokens: 20 },
    ]);
    const usage = { inputTokens: 100, cachedInputTokens: 0, outputTokens: 20 };
    for (const [settingsPath, expected] of [[missingSettings, 'subscription'], [geminiSettings, 'api']] as const) {
      const env = { GEMINI_API_KEY: 'AIza-live', CRUCIBLE_AGY_SETTINGS_PATH: settingsPath };
      const rec = recordUsageEntry(repo, { slug: 'agy-bill', role: 'run', provider: 'agy', model: 'gemini-pro-orchestrator', usage, env });
      expect(rec.billing).toBe(expected);
      const collected = collectWorkspaceConversationUsage({ repoRoot: repo, brainDir, existingEntries: [], env });
      expect(collected.entries).toHaveLength(1);
      expect(collected.entries[0]?.billing).toBe(expected);
    }
    expect(readLedgerEntries(repo).map((e) => (e.kind === 'usage' ? e.billing : null))).toEqual(['subscription', 'api']);

    const badConfigs = [
      { cost: 'bad' },
      { cost: { usdToJpy: 0 } },
      { cost: { usdToJpy: -10 } },
      { cost: { dailySubscriptionBudgetJpy: -1 } },
      { cost: { providerBilling: { unknown: 'api' } } },
      { cost: { providerBilling: { agy: 'free' } } },
      { cost: { modelRates: { '': { inputPer1M: 1, cachedInputPer1M: 0, outputPer1M: 2 } } } },
      { cost: { modelRates: { m1: { inputPer1M: -1, cachedInputPer1M: 0, outputPer1M: 2 } } } },
      { cost: { modelRates: { m1: { inputPer1M: 1, cachedInputPer1M: 0 } } } },
    ];
    for (const bad of badConfigs) {
      fs.writeFileSync(cfgPath, JSON.stringify(bad));
      expect(() => loadConfig(dir)).toThrow();
    }
  });
});

describe('Runner Token Telemetry & Agy Transcript Folding', () => {
  it('reads agy transcripts with cycle-safe subagent folding, resume step-delta, and inline fallback', async () => {
    const brainDir = makeTempDir('crucible-brain-');
    const wtDir = makeTempDir('crucible-wt-');
    writeTranscript(brainDir, 'parent-conv', [
      { step_index: 0, type: 'SYSTEM_MESSAGE', content: 'sys' },
      { step_index: 1, type: 'PLANNER_RESPONSE', model: 'gemini-pro-orchestrator', input_tokens: 1000, cache_read_tokens: 4000, output_tokens: 200, tool_calls: [{ name: 'invoke_subagent', args: {} }] },
      { step_index: 2, type: 'GENERIC', content: 'Created the following subagent:\n{\n  "conversationId": "child-conv"\n}' },
    ]);
    writeTranscript(brainDir, 'child-conv', [
      { step_index: 0, type: 'PLANNER_RESPONSE', model: 'gemini-flash-worker-agy', input_tokens: 500, cache_read_tokens: 1500, output_tokens: 100, tool_calls: [{ name: 'invoke_subagent', args: {} }] },
      { step_index: 1, type: 'GENERIC', content: 'Created the following subagent:\n{\n  "conversationId": "parent-conv"\n}' },
    ]);

    const agg = readAgyTranscriptUsage('parent-conv', { brainDir });
    expect(agg).toEqual({
      inputTokens: 1500,
      cachedInputTokens: 5500,
      outputTokens: 300,
      conversationId: 'parent-conv',
      stepRange: [0, 2],
      modelBreakdown: [
        { model: 'gemini-pro-orchestrator', inputTokens: 1000, cachedInputTokens: 4000, outputTokens: 200 },
        { model: 'gemini-flash-worker-agy', inputTokens: 500, cachedInputTokens: 1500, outputTokens: 100 },
      ],
    });

    // Resume surgeon counts ONLY newly appended steps > prevMaxStep (2)
    const fakeSurgeonSpawn = createFakeSpawn((_cmd, args) => {
      if (args.includes('--conversation')) {
        writeTranscript(brainDir, 'parent-conv', [
          { step_index: 0, type: 'SYSTEM_MESSAGE', content: 'sys' },
          { step_index: 1, type: 'PLANNER_RESPONSE', model: 'gemini-pro-orchestrator', input_tokens: 1000, cache_read_tokens: 4000, output_tokens: 200 },
          { step_index: 2, type: 'GENERIC', content: 'Created the following subagent:\n{\n  "conversationId": "child-conv"\n}' },
          { step_index: 3, type: 'PLANNER_RESPONSE', model: 'gemini-pro-orchestrator', input_tokens: 300, cache_read_tokens: 700, output_tokens: 50 },
        ]);
      }
      return {
        code: 0,
        stdout: [
          JSON.stringify({ event: 'init', init: { conversation_id: 'parent-conv', model: 'gemini-pro-orchestrator' } }),
          JSON.stringify({ event: 'result', result: { conversation_id: 'parent-conv', structured_output: { summary: 'Fixed', filesTouched: ['src/a.ts'] } } }),
        ].join('\n'),
      };
    });

    const resumed = await invokeAgySurgeon(
      { worktreePath: wtDir, model: 'gemini-pro-orchestrator', effort: 'default', prompt: 'fix', resumeConversationId: 'parent-conv', timeoutMs: 5000, env: { ...process.env, CRUCIBLE_AGY_BRAIN_DIR: brainDir } },
      { executablePath: 'fake-agy', spawnImpl: fakeSurgeonSpawn },
    );
    expect(resumed.usage).toEqual({
      inputTokens: 300,
      cachedInputTokens: 700,
      outputTokens: 50,
      conversationId: 'parent-conv',
      stepRange: [3, 3],
      modelBreakdown: [{ model: 'gemini-pro-orchestrator', inputTokens: 300, cachedInputTokens: 700, outputTokens: 50 }],
    });

    // Inline fallback when no transcript exists, and total omission when usage absent
    const inlineParsed = parseAgyStreamJson([
      JSON.stringify({ event: 'step_update', step_update: { text_delta: '', usage: { input_tokens: 10, cache_read_tokens: 20, output_tokens: 5 } } }),
      JSON.stringify({ event: 'result', result: { conversation_id: 'no-file', model: 'gemini-4-carbon-high', structured_output: { ok: true }, total_cost_usd: 0.12 } }),
    ].join('\n'));
    expect(inlineParsed.usage).toEqual({ inputTokens: 10, cachedInputTokens: 20, outputTokens: 5, reportedCostUsd: 0.12 });

    const inlineRun = await invokeAgyRunner(
      { model: 'gemini-4-carbon-high', effort: 'high', prompt: 'hi', jsonSchema: AUDIT_JSON_SCHEMA, timeoutMs: 5000, env: { CRUCIBLE_AGY_BRAIN_DIR: brainDir } },
      {
        executablePath: 'fake-agy',
        spawnImpl: createFakeSpawn(() => ({
          code: 0,
          stdout: JSON.stringify({ event: 'result', result: { conversation_id: 'missing-transcript', structured_output: { ok: 1 }, input_tokens: 40, cache_read_tokens: 60, output_tokens: 10 } }),
        })),
      },
    );
    expect(inlineRun.usage).toEqual({ inputTokens: 40, cachedInputTokens: 60, outputTokens: 10, conversationId: 'missing-transcript' });
  });

  it('normalizes codex uncached inputTokens and parses claude modelUsage while omitting empty usage', async () => {
    const codexParsed = parseCodexJsonl([
      JSON.stringify({ type: 'thread.started', thread_id: 't1' }),
      JSON.stringify({ type: 'turn.started' }),
      JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: '{"ok":true}' } }),
      JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1000, cached_input_tokens: 800, output_tokens: 150 } }),
    ].join('\n'));
    expect(codexParsed.usage).toEqual({ inputTokens: 200, cachedInputTokens: 800, outputTokens: 150 });

    const fakeHome = makeTempDir('crucible-codex-home-');
    const codexRes = await invokeCodexRunner(
      { model: 'gpt-6.1-sol', effort: 'ultra', prompt: 'hi', jsonSchema: AUDIT_JSON_SCHEMA, timeoutMs: 5000, env: {} },
      {
        executablePath: 'fake-codex',
        homeDir: fakeHome,
        spawnImpl: createFakeSpawn(() => ({
          code: 0,
          stdout: [
            JSON.stringify({ type: 'thread.started', thread_id: 't2' }),
            JSON.stringify({ type: 'turn.started' }),
            JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: '{"ok":2}' } }),
            JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 300, cached_input_tokens: 500, output_tokens: 25 } }),
          ].join('\n'),
        })),
      },
    );
    expect(codexRes.usage).toEqual({ inputTokens: 0, cachedInputTokens: 500, outputTokens: 25 });

    // Empty modelUsage must NOT emit usage
    const claudeEmpty = parseClaudeJsonOutput(
      JSON.stringify({ type: 'result', is_error: false, structured_output: { ok: 1 }, modelUsage: { 'claude-opus-5-5': {} } }),
      '',
      0,
    );
    expect('usage' in claudeEmpty).toBe(false);
    expect(claudeEmpty.observedModel).toBe('claude-opus-5-5');

    const claudeRes = await invokeClaudeRunner(
      { model: 'opus', effort: 'high', prompt: 'audit', jsonSchema: AUDIT_JSON_SCHEMA, timeoutMs: 5000 },
      {
        executablePath: 'fake-claude',
        spawnImpl: createFakeSpawn(() => ({
          code: 0,
          stdout: JSON.stringify({
            type: 'result',
            is_error: false,
            structured_output: { ok: 3 },
            total_cost_usd: 0.42,
            modelUsage: {
              'claude-opus-5-5': { inputTokens: 1000, cacheReadInputTokens: 5000, cacheCreationInputTokens: 500, outputTokens: 300, costUSD: 0.40 },
              'claude-haiku-4': { inputTokens: 200, cacheReadInputTokens: 0, outputTokens: 50, costUSD: 0.02 },
            },
          }),
        })),
      },
    );
    expect(claudeRes.usage).toEqual({
      inputTokens: 1200,
      cachedInputTokens: 5000,
      cacheCreationTokens: 500,
      outputTokens: 350,
      reportedCostUsd: 0.42,
      modelBreakdown: [
        { model: 'claude-opus-5-5', inputTokens: 1000, cachedInputTokens: 5000, cacheCreationTokens: 500, outputTokens: 300, reportedCostUsd: 0.40 },
        { model: 'claude-haiku-4', inputTokens: 200, cachedInputTokens: 0, outputTokens: 50, reportedCostUsd: 0.02 },
      ],
    });
  });
});

describe('Pricing, Lazy Ledger, Full Lifecycle ROI, Spillover & CLI', () => {
  it('applies built-in rates, custom modelRates override, reportedCostUsd fallback, and enforces lazy ledger creation', async () => {
    const { repo, config } = await initTempGitRepo();
    expect(readLedgerEntries(repo, config)).toEqual([]);
    expect(fs.existsSync(path.join(repo, 'docs/usage.jsonl'))).toBe(false);
    expect(fs.existsSync(path.join(repo, COST_REPORT_REL_PATH))).toBe(false);

    // Built-in rates: hydrogen/helium/flash before gemini; argon before neon/orchestrator; gpt-oss before gpt-6.3-astra/gpt-6.2-sol/gpt-6.1-sol; sonnet before claude
    expect(DEFAULT_USD_TO_JPY).toBe(160);
    expect(computeUsageCostUsd('gemini-2.5-flash', { inputTokens: 1_000_000, cachedInputTokens: 0, outputTokens: 0 })).toBeCloseTo(0.5, 6);
    expect(computeUsageCostUsd('gemini-4-hydrogen', { inputTokens: 1_000_000, cachedInputTokens: 1_000_000, cacheCreationTokens: 1_000_000, outputTokens: 1_000_000 })).toBeCloseTo(10.95, 6);
    expect(computeUsageCostUsd('gemini-helium-high', { inputTokens: 1_000_000, cachedInputTokens: 1_000_000, cacheCreationTokens: 1_000_000, outputTokens: 1_000_000 })).toBeCloseTo(10.95, 6);
    expect(resolveModelRate('gemini-4-hydrogen-medium')).toMatchObject({ source: 'built-in', tier: 'gemini-hydrogen' });
    expect(resolveModelRate('gemini-helium-high')).toMatchObject({ source: 'built-in', tier: 'gemini-helium' });
    expect(computeUsageCostUsd('gemini-2.5-pro', { inputTokens: 1_000_000, cachedInputTokens: 1_000_000, outputTokens: 1_000_000 })).toBeCloseTo(14.2, 6);
    expect(computeUsageCostUsd('gemini-4-neon', { inputTokens: 1_000_000, cachedInputTokens: 1_000_000, cacheCreationTokens: 1_000_000, outputTokens: 1_000_000 })).toBeCloseTo(21.9, 6);
    expect(computeUsageCostUsd('gemini-4-neon', { inputTokens: 0, cachedInputTokens: 1_000_000, outputTokens: 0 })).toBeCloseTo(0.15, 6);
    expect(computeUsageCostUsd('gemini-pro-orchestrator-neon', { inputTokens: 1_000_000, cachedInputTokens: 1_000_000, outputTokens: 1_000_000 })).toBeCloseTo(18.15, 6);
    expect(computeUsageCostUsd('gemini-pro-orchestrator', { inputTokens: 1_000_000, cachedInputTokens: 1_000_000, outputTokens: 1_000_000 })).toBeCloseTo(24.2, 6);
    expect(computeUsageCostUsd('gemini-4-carbon', { inputTokens: 1_000_000, cachedInputTokens: 1_000_000, cacheCreationTokens: 1_000_000, outputTokens: 1_000_000 })).toBeCloseTo(29.2, 6);
    expect(computeUsageCostUsd('gemini-4-argon', { inputTokens: 1_000_000, cachedInputTokens: 1_000_000, cacheCreationTokens: 1_000_000, outputTokens: 1_000_000 })).toBeCloseTo(14.6, 6);
    expect(computeUsageCostUsd('gemini-pro-orchestrator-argon', { inputTokens: 1_000_000, cachedInputTokens: 1_000_000, cacheCreationTokens: 1_000_000, outputTokens: 1_000_000 })).toBeCloseTo(14.6, 6);
    expect(computeUsageCostUsd('gpt-oss-120b-medium', { inputTokens: 1_000_000, cachedInputTokens: 1_000_000, cacheCreationTokens: 1_000_000, outputTokens: 1_000_000 })).toBeCloseTo(1.27, 6);
    expect(computeUsageCostUsd('gpt-6.3-astra', { inputTokens: 1_000_000, cachedInputTokens: 1_000_000, cacheCreationTokens: 1_000_000, outputTokens: 1_000_000 })).toBeCloseTo(58.4, 6);
    expect(computeUsageCostUsd('gpt-6.2-sol', { inputTokens: 1_000_000, cachedInputTokens: 1_000_000, cacheCreationTokens: 1_000_000, outputTokens: 1_000_000 })).toBeCloseTo(14.6, 6);
    expect(computeUsageCostUsd('gpt-6.1-sol', { inputTokens: 1_000_000, cachedInputTokens: 1_000_000, cacheCreationTokens: 1_000_000, outputTokens: 1_000_000 })).toBeCloseTo(14.6, 6);
    expect(computeUsageCostUsd('claude-sonnet-4', { inputTokens: 1_000_000, cachedInputTokens: 0, outputTokens: 0 })).toBeCloseTo(3.0, 6);
    expect(computeUsageCostUsd('claude-fable-5-2', { inputTokens: 1_000_000, cachedInputTokens: 1_000_000, cacheCreationTokens: 1_000_000, outputTokens: 1_000_000 })).toBeCloseTo(58.2, 6);
    expect(computeUsageCostUsd('claude-opus-5-5', { inputTokens: 1_000_000, cachedInputTokens: 1_000_000, cacheCreationTokens: 1_000_000, outputTokens: 1_000_000 })).toBeCloseTo(29.2, 6);
    expect(computeUsageCostUsd('unknown-model', { inputTokens: 1_000_000, cachedInputTokens: 0, outputTokens: 0 })).toBeCloseTo(2.5, 6);

    expect(resolveModelRate('claude-fable-5-2')).toEqual({
      rate: { inputPer1M: 8.0, cachedInputPer1M: 0.2, cacheWritePer1M: 10.0, outputPer1M: 40 },
      source: 'built-in',
      tier: 'claude-fable',
    });
    expect(resolveModelRate('fable')).toEqual({
      rate: { inputPer1M: 8.0, cachedInputPer1M: 0.2, cacheWritePer1M: 10.0, outputPer1M: 40 },
      source: 'built-in',
      tier: 'claude-fable',
    });
    expect(resolveModelRate('orchestrator-claude-opus-5-5-high')).toEqual({
      rate: { inputPer1M: 4.0, cachedInputPer1M: 0.2, cacheWritePer1M: 5.0, outputPer1M: 20 },
      source: 'built-in',
      tier: 'claude-opus',
    });
    expect(resolveModelRate('gemini-pro-orchestrator-neon-xhigh')).toEqual({
      rate: { inputPer1M: 3.0, cachedInputPer1M: 0.15, cacheWritePer1M: 3.75, outputPer1M: 15 },
      source: 'built-in',
      tier: 'gemini-neon',
    });
    expect(resolveModelRate('gemini-pro-orchestrator-carbon-high')).toEqual({
      rate: { inputPer1M: 4.0, cachedInputPer1M: 0.2, cacheWritePer1M: 5.0, outputPer1M: 20 },
      source: 'built-in',
      tier: 'gemini-carbon',
    });
    expect(resolveModelRate('gemini-pro-orchestrator-argon')).toEqual({
      rate: { inputPer1M: 2.0, cachedInputPer1M: 0.1, cacheWritePer1M: 2.5, outputPer1M: 10 },
      source: 'built-in',
      tier: 'gemini-argon',
    });
    expect(resolveModelRate('gpt-oss-120b-medium')).toEqual({
      rate: { inputPer1M: 0.2, cachedInputPer1M: 0.02, cacheWritePer1M: 0.25, outputPer1M: 0.8 },
      source: 'built-in',
      tier: 'gpt-oss',
    });
    expect(resolveModelRate('gpt-6.3-astra')).toEqual({
      rate: { inputPer1M: 8.0, cachedInputPer1M: 0.4, cacheWritePer1M: 10.0, outputPer1M: 40 },
      source: 'built-in',
      tier: 'gpt-6.3-astra',
    });
    expect(resolveModelRate('gpt-6.2-sol')).toEqual({
      rate: { inputPer1M: 2.0, cachedInputPer1M: 0.1, cacheWritePer1M: 2.5, outputPer1M: 10 },
      source: 'built-in',
      tier: 'gpt-6.2-sol',
    });
    expect(resolveModelRate('gpt-6.1-sol')).toEqual({
      rate: { inputPer1M: 2.0, cachedInputPer1M: 0.1, cacheWritePer1M: 2.5, outputPer1M: 10 },
      source: 'built-in',
      tier: 'gpt-6.1-sol',
    });

    // reportedCostUsd used unless custom modelRates match (exact or substring)
    expect(computeUsageCostUsd('claude-opus-5-5', { inputTokens: 100, cachedInputTokens: 0, outputTokens: 10, reportedCostUsd: 0.77 })).toBeCloseTo(0.77, 6);
    const customCfg: CrucibleConfig = { ...config, cost: { modelRates: { opus: { inputPer1M: 10, cachedInputPer1M: 1, outputPer1M: 20 }, neon: { inputPer1M: 4, cachedInputPer1M: 0.4, outputPer1M: 16 } } } };
    expect(computeUsageCostUsd('claude-opus-5-5', { inputTokens: 1_000_000, cachedInputTokens: 0, outputTokens: 0, reportedCostUsd: 0.77 }, customCfg)).toBeCloseTo(10, 6);
    expect(computeUsageCostUsd('gemini-pro-orchestrator-neon', { inputTokens: 1_000_000, cachedInputTokens: 1_000_000, outputTokens: 1_000_000 }, customCfg)).toBeCloseTo(20.4, 6);
    expect(resolveModelRate('claude-opus-5-5', customCfg)).toEqual({
      rate: { inputPer1M: 10, cachedInputPer1M: 1, outputPer1M: 20 },
      source: 'custom',
      tier: 'opus',
    });

    fs.writeFileSync(path.join(repo, 'specs', 'f1.md'), '# F1\n- **Feature:** auth-core\n');
    fs.writeFileSync(path.join(repo, 'specs', 'f2.md'), '# F2\nFeature: billing-v2\n');
    expect(extractSpecFeature(repo, 'f1')).toBe('auth-core');
    expect(extractSpecFeature(repo, 'f2')).toBe('billing-v2');
    expect(extractSpecFeature(repo, 'missing')).toBe('missing');
  });

  it('tracks discard + forge/run-fix + blind + accept + reverify + idempotent chat import + CLI spillover + VS Code LOC', async () => {
    const { repo, config } = await initTempGitRepo();
    config.cost = { ...config.cost, providerBilling: { agy: 'subscription' } };
    fs.writeFileSync(path.join(repo, 'crucible.config.json'), JSON.stringify(config, null, 2));
    await runGit(repo, ['add', 'crucible.config.json']);
    await runGit(repo, ['commit', '-m', 'pin agy subscription billing']);
    const brainDir = makeTempDir('crucible-e2e-brain-');
    const emptyBrainDir = makeTempDir('crucible-empty-brain-');
    const sharedSpec = '# Widget Feature\n- **Feature:** widget-suite\nImplement widget.';
    fs.writeFileSync(path.join(repo, 'specs', 'widget-v1.md'), sharedSpec);

    // 1. Attempt 1: start -> forge (with usage + tampering attempt) -> discard
    let tamperCleaned = false;
    await runForgeTask({
      repoRoot: repo,
      slug: 'widget-v1',
      config,
      surgeonFn: async (req) => {
        fs.mkdirSync(path.join(req.worktreePath, 'docs'), { recursive: true });
        fs.writeFileSync(path.join(req.worktreePath, 'docs/usage.jsonl'), '{"tampered":true}\n');
        fs.writeFileSync(path.join(req.worktreePath, COST_REPORT_REL_PATH), '# Tampered\n');
        fs.writeFileSync(path.join(req.worktreePath, 'src', 'w1.ts'), 'export const W1 = 1;\n');
        tamperCleaned = true;
        return {
          summary: 'Attempt 1', filesTouched: ['src/w1.ts'], conversationId: 'w1-conv',
          usage: { inputTokens: 500_000, cachedInputTokens: 0, outputTokens: 50_000, modelBreakdown: [{ model: 'gemini-pro-orchestrator', inputTokens: 500_000, cachedInputTokens: 0, outputTokens: 50_000 }] },
        };
      },
    });
    expect(tamperCleaned).toBe(true);
    const wt1 = path.join(repo, '.crucible-runtime', 'worktrees', 'widget-v1');
    expect(fs.existsSync(path.join(wt1, 'docs/usage.jsonl'))).toBe(false);
    expect(fs.existsSync(path.join(wt1, COST_REPORT_REL_PATH))).toBe(false);

    await discardWorktree({ repoRoot: repo, slug: 'widget-v1', reason: 'Wrong design', brainDir: emptyBrainDir });
    expect(await runGit(repo, ['status', '--short'])).toBe('');

    // 2. Attempt 2: widget-v2 fails verify once, fixes via forge-fix (rework: true), runs blind (with explicit codex deferred), accepts
    const twoModelConfig: CrucibleConfig = {
      ...config,
      evaluators: config.evaluators.map((e) => (e.id === 'codex' ? { ...e, optIn: false } : e)),
    };
    fs.writeFileSync(path.join(repo, 'specs', 'widget-v2.md'), sharedSpec);
    let attempt = 0;
    const forgeRes = await runForgeTask({
      repoRoot: repo,
      slug: 'widget-v2',
      config: twoModelConfig,
      runBlind: true,
      mode: 'audit',
      surgeonFn: async (req) => {
        attempt += 1;
        fs.writeFileSync(path.join(req.worktreePath, 'src', 'widget.ts'), attempt === 1 ? 'export const BAD: number = "x";\n' : 'export function widget(): number {\n  return 42;\n}\n');
        fs.writeFileSync(path.join(req.worktreePath, 'tests', 'widget.test.ts'), 'import { expect, it } from "vitest";\nimport { widget } from "../src/widget.js";\nit("w", () => expect(widget()).toBe(42));\n');
        return {
          summary: `Attempt ${attempt}`,
          filesTouched: ['src/widget.ts', 'tests/widget.test.ts'],
          conversationId: 'w2-conv',
          usage: attempt === 1
            ? { inputTokens: 1_000_000, cachedInputTokens: 1_000_000, outputTokens: 100_000, modelBreakdown: [{ model: 'gemini-pro-orchestrator', inputTokens: 1_000_000, cachedInputTokens: 1_000_000, outputTokens: 100_000 }] }
            : { inputTokens: 200_000, cachedInputTokens: 800_000, outputTokens: 20_000, modelBreakdown: [{ model: 'gemini-pro-orchestrator', inputTokens: 200_000, cachedInputTokens: 800_000, outputTokens: 20_000 }] },
        };
      },
      runners: {
        agy: async () => ({
          parsedJson: { recommendation: 'APPROVE', conceptualIntegrityScore: 9, summary: 'ok', discardRationale: '', findings: [] },
          observedModel: 'gemini-pro-orchestrator',
          usage: { inputTokens: 100_000, cachedInputTokens: 0, outputTokens: 10_000 },
        }),
        codex: async () => { throw new Error('429 usage limit'); },
        claude: async () => ({
          parsedJson: { recommendation: 'APPROVE', conceptualIntegrityScore: 9, summary: 'ok', discardRationale: '', findings: [] },
          observedModel: 'claude-opus-5-5',
          usage: { inputTokens: 50_000, cachedInputTokens: 100_000, outputTokens: 5_000, reportedCostUsd: 0.42 },
        }),
      },
    });
    expect(forgeRes.canMerge).toBe(true);
    expect(forgeRes.digest).toContain('Cost: API換算');
    expect(forgeRes.digest.split(/\r?\n/).length).toBeLessThanOrEqual(MAX_FORGE_DIGEST_LINES);

    // formatForgeDigest 5/6-arg & trailing costSummary check
    const d5 = formatForgeDigest(null, 'ok', forgeRes.verification, 'widget-v2', 'abc1234');
    const d7 = formatForgeDigest(null, 'ok', forgeRes.verification, 'widget-v2', 'abc1234', 4, '¥500');
    expect(d5).not.toContain('Cost:');
    expect(d7).toContain('Cost: ¥500');

    // Audit prompt excludes docs/usage.jsonl and docs/cost-report.md even if present in a branch
    const wt2 = path.join(repo, '.crucible-runtime', 'worktrees', 'widget-v2');
    const baseSha2 = await runGit(wt2, ['merge-base', 'main', 'HEAD']);
    fs.mkdirSync(path.join(wt2, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(wt2, 'docs/usage.jsonl'), '{"secretLedgerLeak":true}\n');
    fs.writeFileSync(path.join(wt2, COST_REPORT_REL_PATH), '# SECRET_REPORT_LEAK\n');
    await runGit(wt2, ['add', 'docs/usage.jsonl', COST_REPORT_REL_PATH]);
    await runGit(wt2, ['commit', '-m', 'temp leak check']);
    const auditPrompt = (await buildAuditBundle({ repoRoot: repo, worktreePath: wt2, baseCommitSha: baseSha2, specRelPath: 'specs/widget-v2.md', maxBundleBytes: 180_000 })).prompt;
    expect(auditPrompt).not.toContain('secretLedgerLeak');
    expect(auditPrompt).not.toContain('SECRET_REPORT_LEAK');
    await runGit(wt2, ['reset', '--hard', 'HEAD~1']);

    // Accept widget-v2 cleanly -> git status clean
    const accepted = await acceptWorktree({ repoRoot: repo, slug: 'widget-v2', brainDir: emptyBrainDir });
    expect(accepted.pendingEvaluators).toEqual(['codex']);
    expect(await runGit(repo, ['status', '--short'])).toBe('');

    // Reverify post-accept -> records reverify usage and commits cleanly
    await reverifyTrial({
      repoRoot: repo,
      slug: 'widget-v2',
      config: twoModelConfig,
      runners: {
        agy: async () => ({ parsedJson: { recommendation: 'APPROVE', conceptualIntegrityScore: 9, summary: 'ok', discardRationale: '', findings: [] }, observedModel: 'gemini-pro-orchestrator' }),
        codex: async () => ({
          parsedJson: { recommendation: 'APPROVE', conceptualIntegrityScore: 9, summary: 'ok', discardRationale: '', findings: [] },
          observedModel: 'gpt-6.1-sol/ultra',
          usage: { inputTokens: 80_000, cachedInputTokens: 20_000, outputTokens: 10_000 },
        }),
        claude: async () => ({ parsedJson: { recommendation: 'APPROVE', conceptualIntegrityScore: 9, summary: 'ok', discardRationale: '', findings: [] }, observedModel: 'claude-opus-5-5' }),
      },
    });
    expect(await runGit(repo, ['status', '--short'])).toBe('');

    // 3. Idempotent chat import (parent + subagent) grouped under widget-suite
    writeTranscript(brainDir, 'chat-child', [
      { step_index: 0, type: 'PLANNER_RESPONSE', model: 'gemini-flash-worker-agy', input_tokens: 100_000, cache_read_tokens: 0, output_tokens: 10_000 },
    ]);
    writeTranscript(brainDir, 'chat-parent', [
      { step_index: 0, type: 'PLANNER_RESPONSE', model: 'gemini-pro-orchestrator', input_tokens: 200_000, cache_read_tokens: 100_000, output_tokens: 20_000, tool_calls: [{ name: 'invoke_subagent', args: {} }] },
      { step_index: 1, type: 'GENERIC', content: 'Created the following subagent:\n{\n  "conversationId": "chat-child"\n}' },
    ]);

    const imp1 = importConversationUsage({ repoRoot: repo, conversationId: 'chat-parent', slug: 'widget-v2', feature: 'widget-suite', brainDir, config });
    expect(imp1.imported).toBe(true);
    expect(imp1.totalTokens).toBe(430_000);
    // Repeat import with no new steps -> no-op
    const imp2 = importConversationUsage({ repoRoot: repo, conversationId: 'chat-parent', slug: 'widget-v2', feature: 'widget-suite', brainDir, config });
    expect(imp2.imported).toBe(false);
    // Append new step -> imports only step 2
    writeTranscript(brainDir, 'chat-parent', [
      { step_index: 0, type: 'PLANNER_RESPONSE', model: 'gemini-pro-orchestrator', input_tokens: 200_000, cache_read_tokens: 100_000, output_tokens: 20_000, tool_calls: [{ name: 'invoke_subagent', args: {} }] },
      { step_index: 1, type: 'GENERIC', content: 'Created the following subagent:\n{\n  "conversationId": "chat-child"\n}' },
      { step_index: 2, type: 'PLANNER_RESPONSE', model: 'gemini-pro-orchestrator', input_tokens: 50_000, cache_read_tokens: 0, output_tokens: 5_000 },
    ]);
    const imp3 = importConversationUsage({ repoRoot: repo, conversationId: 'chat-parent', slug: 'widget-v2', feature: 'widget-suite', brainDir, config });
    expect(imp3.imported).toBe(true);
    expect(imp3.totalTokens).toBe(55_000);

    // Superseded forge entry test: a second forge in same attempt marks earlier forge as rework
    const sWork = await startWorktree({ repoRoot: repo, slug: 'active-feat', initSpec: true });
    fs.writeFileSync(path.join(sWork.worktreePath, 'src', 'active.ts'), 'export const A = 1;\nexport const B = 2;\n');
    await runGit(sWork.worktreePath, ['add', '.']);
    await runGit(sWork.worktreePath, ['commit', '-m', 'active commit']);
    recordUsageEntry(repo, { slug: 'active-feat', feature: 'active-feat', role: 'run', provider: 'agy', model: 'gemini-pro-orchestrator', usage: { inputTokens: 100_000, cachedInputTokens: 0, outputTokens: 10_000 }, timestamp: '2026-11-18T10:00:00Z' }, config);
    recordUsageEntry(repo, { slug: 'active-feat', feature: 'active-feat', role: 'run', provider: 'agy', model: 'gemini-pro-orchestrator', usage: { inputTokens: 100_000, cachedInputTokens: 0, outputTokens: 10_000 }, timestamp: '2026-11-18T10:01:00Z' }, config);

    // 4. Report assertions + CLI `crucible cost --quota-pct 33` + overview.md + VS Code parseOverviewLoc
    const report = computeCostReport(repo, { config, feature: 'widget-suite', quotaPct: 33, dailySubscriptionBudgetJpy: 500 });
    expect(report.usdToJpy).toBe(160);
    expect(report.featureRows).toHaveLength(1);
    const feat = report.featureRows[0]!;
    expect(feat.status).toBe('ACCEPTED');
    expect(feat.slugs).toEqual(['widget-v1', 'widget-v2']);
    expect(feat.discards).toBe(1);
    expect(feat.fixRuns).toBe(1);
    expect(feat.chatImports).toBe(2);
    expect(feat.deliveredLines).toBeGreaterThanOrEqual(4);
    expect(feat.jpyPerLine).toBeGreaterThan(0);
    expect(feat.effectiveJpyPerLine).toBeGreaterThan(0);
    expect(feat.jpyPerLine!).toBeGreaterThan(feat.effectiveJpyPerLine!);
    expect(report.totals.reworkRatePct).toBeGreaterThan(0);
    expect(report.quotaProjection?.impliedFullQuotaJpy).toBeCloseTo(report.latestDayAgyJpy * (100 / 33), 2);
    expect(report.spilloverScenarios.map((s) => s.spilloverPct)).toEqual([25, 50, 100]);

    const md = renderCostReportMarkdown(report);
    expect(md).toContain('USD ');
    expect(md).not.toContain('$');

    const overview = renderOverviewMarkdown(repo);
    expect(overview.split(/\r?\n/).length).toBeLessThanOrEqual(MAX_OVERVIEW_LINES);
    const costLine = overview.split(/\r?\n/).find((l) => l.includes('累計開発コスト'))!;
    expect(costLine).toBeTruthy();
    expect(costLine.toUpperCase()).not.toContain('LOC');
    const widgetV2Report = computeCostReport(repo, { config, slug: 'widget-v2' });
    const expectedWidgetV2Jpy = Math.round(widgetV2Report.totals.grossUsd * 160).toLocaleString('en-US');
    expect(widgetV2Report.totals.grossJpy).toBeCloseTo(widgetV2Report.totals.grossUsd * 160, 6);
    expect(overview).toMatch(new RegExp(`- \`\\d{4}-\\d{2}-\\d{2}\` \`¥${expectedWidgetV2Jpy}\` \\*\\*\`widget-v2\`\\*\\*.*\\[手戻り\\d+%\\]`));
    expect(parseOverviewLoc(overview)).toMatch(/^\d+\s*LOC$/);
    expect(readLedgerEntries(repo).length).toBeGreaterThanOrEqual(8);

    // Verify dailyOverflowJpy calculation when agy subscription spend exceeds daily budget
    expect(report.dailyBreakdown.length).toBeGreaterThanOrEqual(1);
    expect(report.dailyBreakdown[0]!.dailyOverflowJpy).toBeCloseTo(Math.max(0, report.dailyBreakdown[0]!.agyJpy - 500), 1);

    // Active feature rework attribution (superseded forge = 50% rework) & live worktree diff lines
    const activeReport = computeCostReport(repo, { config, slug: 'active-feat' });
    expect(activeReport.totals.reworkRatePct).toBeCloseTo(50, 5);
    expect(activeReport.featureRows[0]?.status).toBe('ACTIVE');
    expect(activeReport.featureRows[0]?.deliveredLines).toBeGreaterThanOrEqual(2);

    // Execute CLI `crucible cost --quota-pct 33 --json`
    // Lazy creation on empty repo via CLI `crucible cost --write`
    const emptyRepo = await initTempGitRepo();
    const emptyCli = spawnSync(process.execPath, [path.join(REPO_ROOT, 'dist', 'cli.js'), 'cost', '--repo', emptyRepo.repo, '--write'], { encoding: 'utf8' });
    expect(emptyCli.status).toBe(0);
    expect(fs.existsSync(path.join(emptyRepo.repo, 'docs/usage.jsonl'))).toBe(false);
    expect(fs.existsSync(path.join(emptyRepo.repo, COST_REPORT_REL_PATH))).toBe(false);

    const cliOut = spawnSync(process.execPath, [path.join(REPO_ROOT, 'dist', 'cli.js'), 'cost', '--repo', repo, '--feature', 'widget-suite', '--quota-pct', '33', '--usd-jpy', '155', '--json'], { encoding: 'utf8' });
    expect(cliOut.status).toBe(0);
    const cliJson = JSON.parse(cliOut.stdout) as { quotaProjection?: { quotaPct: number; impliedFullQuotaJpy: number } };
    expect(cliJson.quotaProjection?.quotaPct).toBe(33);
    expect(cliJson.quotaProjection?.impliedFullQuotaJpy).toBeGreaterThan(0);

    // CLI `cost import` with --billing api & --rework
    writeTranscript(brainDir, 'cli-conv', [{ step_index: 0, type: 'PLANNER_RESPONSE', model: 'gemini-pro-orchestrator', input_tokens: 10_000, cache_read_tokens: 0, output_tokens: 1_000 }]);
    const cliImp = spawnSync(process.execPath, [path.join(REPO_ROOT, 'dist', 'cli.js'), 'cost', 'import', 'cli-conv', '--repo', repo, '--slug', 'widget-v2', '--feature', 'widget-suite', '--rework', '--billing', 'api'], {
      encoding: 'utf8',
      env: { ...process.env, CRUCIBLE_AGY_BRAIN_DIR: brainDir },
    });
    expect(cliImp.status).toBe(0);
    expect(cliImp.stdout).toContain('Imported cli-conv');
    const runtimeOv = fs.readFileSync(path.join(repo, RUNTIME_OVERVIEW_REL_PATH), 'utf8');
    expect(runtimeOv).toContain('累計開発コスト');
    expect(fs.existsSync(path.join(repo, OVERVIEW_FILE_NAME))).toBe(false);
    expect(parseOverviewLoc(runtimeOv)).toMatch(/^\d+\s*LOC$/);
    expect(computeWorkspaceStatus(repo).text).toContain('active-feat');
  });

  it('attributes consultation role, --no-children, real transcript created_at dates, and renders roleBreakdown', async () => {
    const { repo, config } = await initTempGitRepo();
    const brainDir = makeTempDir('crucible-consult-brain-');

    writeTranscript(brainDir, 'consult-child', [
      { step_index: 0, type: 'PLANNER_RESPONSE', created_at: '2026-11-10T10:00:00Z', model: 'gemini-flash-worker-agy', input_tokens: 50_000, cache_read_tokens: 0, output_tokens: 5_000 },
    ]);
    writeTranscript(brainDir, 'consult-parent', [
      { step_index: 0, type: 'PLANNER_RESPONSE', created_at: '2026-11-01T01:00:00Z', model: 'gemini-pro-orchestrator-neon', input_tokens: 10_000, cache_read_tokens: 40_000, output_tokens: 1_000, tool_calls: [{ name: 'invoke_subagent', args: {} }] },
      { step_index: 1, type: 'GENERIC', created_at: '2026-11-10T16:00:00Z', content: 'Created the following subagent:\n{\n  "conversationId": "consult-child"\n}' },
    ]);

    // includeChildren: false excludes child tokens and uses real created_at (2026-11-10T16:00:00Z => 2026-11-11 JST)
    const impNoChild = importConversationUsage({
      repoRoot: repo, conversationId: 'consult-parent', slug: 'consult-feat', role: 'plan', includeChildren: false, brainDir, config,
    });
    expect(impNoChild.imported).toBe(true);
    expect(impNoChild.totalTokens).toBe(51_000);
    expect(impNoChild.entry?.role).toBe('plan');
    expect(impNoChild.entry?.timestamp).toBe('2026-11-10T16:00:00Z');

    // Add step 2 with a different real created_at timestamp via CLI --role consultation --no-children
    writeTranscript(brainDir, 'consult-parent', [
      { step_index: 0, type: 'PLANNER_RESPONSE', created_at: '2026-11-01T01:00:00Z', model: 'gemini-pro-orchestrator-neon', input_tokens: 10_000, cache_read_tokens: 40_000, output_tokens: 1_000, tool_calls: [{ name: 'invoke_subagent', args: {} }] },
      { step_index: 1, type: 'GENERIC', created_at: '2026-11-10T16:00:00Z', content: 'Created the following subagent:\n{\n  "conversationId": "consult-child"\n}' },
      { step_index: 2, type: 'PLANNER_RESPONSE', created_at: '2026-11-12T03:00:00Z', model: 'gemini-pro-orchestrator-neon', input_tokens: 5_000, cache_read_tokens: 20_000, output_tokens: 500 },
    ]);

    const cliImp = spawnSync(
      process.execPath,
      [path.join(REPO_ROOT, 'dist', 'cli.js'), 'cost', 'import', 'consult-parent', '--repo', repo, '--slug', 'consult-feat', '--role', 'plan', '--no-children'],
      { encoding: 'utf8', env: { ...process.env, CRUCIBLE_AGY_BRAIN_DIR: brainDir } },
    );
    expect(cliImp.status).toBe(0);
    expect(cliImp.stdout).toContain('25500 tokens');

    const badRole = spawnSync(
      process.execPath,
      [path.join(REPO_ROOT, 'dist', 'cli.js'), 'cost', 'import', 'consult-parent', '--repo', repo, '--role', 'invalid-role'],
      { encoding: 'utf8', env: { ...process.env, CRUCIBLE_AGY_BRAIN_DIR: brainDir } },
    );
    expect(badRole.status).not.toBe(0);

    // Add forge, blind, chat entries and verify roleBreakdown grouping & Markdown rendering
    recordUsageEntry(repo, { slug: 'consult-feat', role: 'run', provider: 'agy', model: 'gemini-pro-orchestrator-neon', usage: { inputTokens: 20_000, cachedInputTokens: 80_000, outputTokens: 2_000 }, timestamp: '2026-11-12T04:00:00Z' }, config);
    recordUsageEntry(repo, { slug: 'consult-feat', role: 'review', provider: 'codex', model: 'gpt-6.1-sol', usage: { inputTokens: 10_000, cachedInputTokens: 0, outputTokens: 1_000 }, timestamp: '2026-11-12T05:00:00Z' }, config);

    const report = computeCostReport(repo, { config });
    expect(report.dailyBreakdown.map((d) => d.date)).toEqual(['2026-11-11', '2026-11-12']);
    expect(report.featureRows[0]?.chatImports).toBe(2);
    expect(report.roleBreakdown.map((r) => r.role)).toEqual(['plan', 'worker', 'review']);
    expect(report.roleBreakdown.find((r) => r.role === 'plan')?.runs).toBe(2);
    expect(report.roleBreakdown.find((r) => r.role === 'plan')?.cacheHitRatePct).toBeCloseTo(80, 2);

    const md = renderCostReportMarkdown(report);
    expect(md).toContain('## 4. Role別内訳');
    expect(md).toContain('| plan | 2 |');
    expect(md).toContain('| worker | 1 |');
    expect(md).toContain('| review | 1 |');
    expect(md).toContain('USD ');
    expect(md).not.toContain('$');
  });

  it('backfills git lifecycle entries in-memory and auto-syncs workspace transcripts via syncWorkspaceConversationUsage and CLI', async () => {
    const { repo, config } = await initTempGitRepo();
    const brainDir = makeTempDir('crucible-sync-brain-');
    const emptyBrainDir = makeTempDir('crucible-empty-brain-');

    // 1. Accept one task and discard another BEFORE any usage.jsonl exists (Method A workflow)
    fs.writeFileSync(path.join(repo, 'specs', 'method-a-ok.md'), '# Method A\n- **Feature:** alpha-suite\nDeliver ok.');
    const wtOk = await startWorktree({ repoRoot: repo, slug: 'method-a-ok' });
    fs.writeFileSync(path.join(wtOk.worktreePath, 'src', 'ok.ts'), 'export const A = 1;\nexport const B = 2;\nexport const C = 3;\n');
    await runGit(wtOk.worktreePath, ['add', '.']);
    await runGit(wtOk.worktreePath, ['commit', '-m', 'feat(method-a-ok): add 3 lines']);
    await acceptWorktree({ repoRoot: repo, slug: 'method-a-ok', brainDir: emptyBrainDir });

    fs.writeFileSync(path.join(repo, 'specs', 'method-a-bad.md'), '# Method A Bad\n- **Feature:** alpha-suite\nFail.');
    const wtBad = await startWorktree({ repoRoot: repo, slug: 'method-a-bad' });
    fs.writeFileSync(path.join(wtBad.worktreePath, 'src', 'bad.ts'), 'export const BAD = 0;\n');
    await runGit(wtBad.worktreePath, ['add', '.']);
    await runGit(wtBad.worktreePath, ['commit', '-m', 'wip']);
    await discardWorktree({ repoRoot: repo, slug: 'method-a-bad', reason: 'Abandoned design', brainDir: emptyBrainDir });

    // 2. Populate brainDir with surgeon, consultation, old, and unrelated/prefix-colliding transcripts
    writeTranscript(brainDir, 'conv-surgeon-ok', [
      { step_index: 0, type: 'SYSTEM_MESSAGE', content: `Rules mention invoke_subagent prose. Working in ${path.join(repo, '.crucible-runtime', 'worktrees', 'method-a-ok')}` },
      { step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-11-19T01:00:00Z', model: 'gemini-flash-worker-agy', input_tokens: 10_000, cache_read_tokens: 90_000, output_tokens: 1_000 },
    ]);
    writeTranscript(brainDir, 'conv-surgeon-bad', [
      { step_index: 0, type: 'USER_INPUT', content: `Worktree: ${repo.replace(/\\/g, '/')}/.crucible-runtime/worktrees/method-a-bad` },
      { step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-11-19T01:05:00Z', model: 'gemini-flash-worker-agy', input_tokens: 5_000, cache_read_tokens: 45_000, output_tokens: 500 },
    ]);
    writeTranscript(brainDir, 'conv-consult', [
      { step_index: 0, type: 'USER_INPUT', content: `Inspect ${path.join(repo, 'overview.md')} and ${path.join(repo, '.crucible-runtime', 'worktrees', 'method-a-ok')}` },
      { step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-11-19T01:10:00Z', model: 'gemini-pro-orchestrator-neon', input_tokens: 20_000, cache_read_tokens: 80_000, output_tokens: 2_000, tool_calls: [{ name: 'invoke_subagent', args: {} }] },
      { step_index: 2, type: 'GENERIC', content: 'Created the following subagent:\n{\n  "conversationId": "conv-surgeon-ok"\n}' },
    ]);
    writeTranscript(brainDir, 'conv-other-prefix', [
      { step_index: 0, type: 'USER_INPUT', content: `Unrelated repo ${repo.replace(/\\/g, '/')}-other/src/a.ts` },
      { step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-11-19T01:15:00Z', model: 'gemini-flash-worker-agy', input_tokens: 99_000, cache_read_tokens: 0, output_tokens: 1_000 },
    ]);
    writeTranscript(brainDir, 'conv-stale', [
      { step_index: 0, type: 'USER_INPUT', content: `Old session in ${repo.replace(/\\/g, '/')}` },
      { step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-11-01T00:00:00Z', model: 'gemini-flash-worker-agy', input_tokens: 50_000, cache_read_tokens: 0, output_tokens: 500 },
    ]);
    const staleFile = path.join(brainDir, 'conv-stale', '.system_generated', 'logs', 'transcript.jsonl');
    const oldDate = new Date(Date.now() - 48 * 3_600_000);
    fs.utimesSync(staleFile, oldDate, oldDate);

    // Check read-only backfillLifecycleFromGit in-memory behavior first
    const syntheticUsage = [
      { id: 'u1', kind: 'usage' as const, timestamp: '2026-11-19T01:00:00Z', slug: 'method-a-ok', feature: 'alpha-suite', role: 'worker' as const, provider: 'agy' as const, model: 'gemini-flash-worker-agy', billing: 'subscription' as const, rework: false, usage: { inputTokens: 1000, cachedInputTokens: 0, outputTokens: 100 } },
    ];
    const backfilled = backfillLifecycleFromGit(repo, syntheticUsage);
    expect(backfilled).toHaveLength(1);
    expect(backfilled[0]?.event).toBe('merge');
    expect(backfilled[0]?.deliveredLines).toBe(3);
    const inMemReport = computeCostReport(repo, { config, entries: syntheticUsage });
    expect(inMemReport.featureRows[0]?.status).toBe('ACCEPTED');
    expect(inMemReport.featureRows[0]?.deliveredLines).toBe(3);
    expect(fs.existsSync(path.join(repo, 'docs/usage.jsonl'))).toBe(false);

    // 3. Run syncWorkspaceConversationUsage with sinceHours=24 (skips conv-stale and conv-other-prefix)
    const syncRes = syncWorkspaceConversationUsage({ repoRoot: repo, brainDir, sinceHours: 24, config });
    expect(syncRes.scanned).toBe(4);
    expect(syncRes.importedCount).toBe(3);
    expect(syncRes.backfilledLifecycleCount).toBe(2);
    expect(syncRes.totalNewTokens).toBe(101_000 + 50_500 + 102_000);

    const ledger = readLedgerEntries(repo);
    expect(ledger.filter((e) => e.kind === 'usage' && e.slug === 'method-a-ok' && e.role === 'worker')).toHaveLength(1);
    expect(ledger.filter((e) => e.kind === 'usage' && e.slug === 'consultation' && e.role === 'plan')).toHaveLength(1);
    expect(ledger.filter((e) => e.kind === 'lifecycle')).toHaveLength(2);

    const reportAfter = computeCostReport(repo, { config });
    const alphaRow = reportAfter.featureRows.find((r) => r.feature === 'alpha-suite')!;
    expect(alphaRow.status).toBe('ACCEPTED');
    expect(alphaRow.deliveredLines).toBe(3);
    expect(alphaRow.discards).toBe(1);

    // Repeat sync is idempotent (0 new imports, 0 new backfills)
    const syncRepeat = syncWorkspaceConversationUsage({ repoRoot: repo, brainDir, sinceHours: 24, config });
    expect(syncRepeat.importedCount).toBe(0);
    expect(syncRepeat.backfilledLifecycleCount).toBe(0);

    // CLI `crucible cost sync --since-hours 0` picks up conv-stale cleanly
    const cliSync = spawnSync(
      process.execPath,
      [path.join(REPO_ROOT, 'dist', 'cli.js'), 'cost', 'sync', '--repo', repo, '--since-hours', '0', '--billing', 'subscription'],
      { encoding: 'utf8', env: { ...process.env, CRUCIBLE_AGY_BRAIN_DIR: brainDir } },
    );
    expect(cliSync.status).toBe(0);
    expect(cliSync.stdout).toContain('imported=1');
    expect(cliSync.stdout).toContain('50500');
  });

  it('tracks second-opinion role separately in SQLite ledger, computeCostReport, and markdown report', async () => {
    const { repo, config } = await initTempGitRepo();
    fs.writeFileSync(path.join(repo, 'specs', 'stuck-task.md'), '# Stuck Task\n- **Feature:** stuck-suite\nInvestigate verify failure.');
    await startWorktree({ repoRoot: repo, slug: 'stuck-task' });

    updateTaskOverview(repo, 'stuck-task', { phase: 'VERIFY_FAILED', verifyAttempts: 2, note: '2nd fail' });
    expect(renderOverviewMarkdown(repo)).toContain('crucible consult');

    withStateDb(repo, (db) => {
      db.insertLedgerEntries([{
        id: 'sec-op-1',
        kind: 'usage',
        timestamp: new Date().toISOString(),
        slug: 'stuck-task',
        feature: 'stuck-suite',
        role: 'second-opinion',
        provider: 'codex',
        model: 'gpt-6.3-astra/ultra',
        billing: 'subscription',
        rework: false,
        usage: { inputTokens: 4000, cachedInputTokens: 8000, outputTokens: 1500 },
      }]);
    });

    const ledger = readLedgerEntries(repo);
    const secondOp = ledger.find((e) => e.kind === 'usage' && e.role === 'second-opinion');
    expect(secondOp).toBeTruthy();
    if (secondOp?.kind === 'usage') {
      expect(secondOp.slug).toBe('stuck-task');
      expect(secondOp.feature).toBe('stuck-suite');
      expect(secondOp.provider).toBe('codex');
      expect(secondOp.model).toBe('gpt-6.3-astra/ultra');
      expect(secondOp.usage).toEqual({ inputTokens: 4000, cachedInputTokens: 8000, outputTokens: 1500 });
    }

    const report = computeCostReport(repo, { config });
    expect(report.roleBreakdown.map((r) => r.role)).toContain('second-opinion');
    const md = renderCostReportMarkdown(report);
    expect(md).toContain('| second-opinion | 1 |');
  });

  it('supports dual Antigravity brain directories across resolution, cross-dir folding, runners, and deduplicated sync', async () => {
    const dir1 = makeTempDir('crucible-brain-ide-');
    const dir2 = makeTempDir('crucible-brain-cli-');
    const wtDir = makeTempDir('crucible-dual-wt-');
    const { repo, config } = await initTempGitRepo();

    // Default dual directories & explicit override isolation (never falls back to ~/.gemini)
    const defaults = resolveAgyBrainDirs({});
    expect(defaults).toEqual([
      path.join(os.homedir(), '.gemini', 'antigravity', 'brain'),
      path.join(os.homedir(), '.gemini', 'antigravity-cli', 'brain'),
    ]);
    expect(resolveAgyBrainDir({})).toBe(defaults[0]);

    const joinedEnv = { CRUCIBLE_AGY_BRAIN_DIR: ` ${dir1} ${path.delimiter} ${dir2} ${path.delimiter} ${dir1} ` };
    expect(resolveAgyBrainDirs(joinedEnv)).toEqual([normalizeWinPath(dir1), normalizeWinPath(dir2)]);
    if (process.platform === 'win32') {
      expect(resolveAgyBrainDirs({ CRUCIBLE_AGY_BRAIN_DIR: `${dir1};${dir1.toLowerCase()};${dir1.toUpperCase()}\\` })).toEqual([normalizeWinPath(dir1)]);
    }
    expect(resolveAgyBrainDirs({ CRUCIBLE_AGY_BRAIN_DIR: dir1 }, dir2)).toEqual([normalizeWinPath(dir2)]);

    expect(() => findAgyTranscriptPath('../bad', [dir1, dir2])).toThrow(/Invalid conversationId/);
    expect(findAgyTranscriptPath('missing-conv', [dir1, dir2])).toBeNull();

    // Cross-dir parent (dir1) -> child (dir2) folding + explicit brainDir isolation
    writeTranscript(dir1, 'cross-parent', [
      { step_index: 0, type: 'PLANNER_RESPONSE', model: 'gemini-pro-orchestrator-neon', input_tokens: 1_000, cache_read_tokens: 2_000, output_tokens: 100, tool_calls: [{ name: 'invoke_subagent', args: {} }] },
      { step_index: 1, type: 'GENERIC', content: 'Created the following subagent:\n{\n  "conversationId": "cross-child"\n}' },
    ]);
    writeTranscript(dir2, 'cross-child', [
      { step_index: 0, type: 'PLANNER_RESPONSE', model: 'gemini-flash-worker-agy', input_tokens: 400, cache_read_tokens: 600, output_tokens: 50 },
    ]);
    expect(findAgyTranscriptPath('cross-child', [dir1, dir2])).toBe(path.join(dir2, 'cross-child', '.system_generated', 'logs', 'transcript.jsonl'));

    const folded = readAgyTranscriptUsage('cross-parent', { env: joinedEnv });
    expect(folded?.inputTokens).toBe(1_400);
    expect(folded?.cachedInputTokens).toBe(2_600);
    expect(folded?.outputTokens).toBe(150);
    // Passing explicit brainDir must NOT consult dir2 or ~/.gemini
    const isolatedOnlyDir1 = readAgyTranscriptUsage('cross-parent', { brainDir: dir1 });
    expect(isolatedOnlyDir1?.inputTokens).toBe(1_000);

    // importConversationUsage from 2nd dir
    writeTranscript(dir2, 'cli-only-conv', [
      { step_index: 0, type: 'PLANNER_RESPONSE', created_at: '2026-11-19T02:00:00Z', model: 'gemini-4-carbon-high', input_tokens: 3_000, cache_read_tokens: 1_000, output_tokens: 200 },
    ]);
    const impDir2 = importConversationUsage({ repoRoot: repo, conversationId: 'cli-only-conv', slug: 'cli-task', env: joinedEnv, config });
    expect(impDir2.imported).toBe(true);
    expect(impDir2.totalTokens).toBe(4_200);

    // invokeAgyRunner & invokeAgySurgeon (including resume step-delta) reading from 2nd dir
    writeTranscript(dir2, 'runner-dir2', [
      { step_index: 0, type: 'PLANNER_RESPONSE', model: 'gemini-4-carbon-high', input_tokens: 800, cache_read_tokens: 200, output_tokens: 80 },
    ]);
    const runnerRes = await invokeAgyRunner(
      { model: 'gemini-4-carbon-high', effort: 'high', prompt: 'audit', jsonSchema: AUDIT_JSON_SCHEMA, timeoutMs: 5000, env: joinedEnv },
      {
        executablePath: 'fake-agy',
        spawnImpl: createFakeSpawn(() => ({
          code: 0,
          stdout: JSON.stringify({ event: 'result', result: { conversation_id: 'runner-dir2', structured_output: { ok: true } } }),
        })),
      },
    );
    expect(runnerRes.usage).toEqual({
      inputTokens: 800, cachedInputTokens: 200, outputTokens: 80, conversationId: 'runner-dir2', stepRange: [0, 0],
      modelBreakdown: [{ model: 'gemini-4-carbon-high', inputTokens: 800, cachedInputTokens: 200, outputTokens: 80 }],
    });

    writeTranscript(dir2, 'surgeon-dir2', [
      { step_index: 0, type: 'PLANNER_RESPONSE', model: 'gemini-pro-orchestrator-neon', input_tokens: 5_000, cache_read_tokens: 10_000, output_tokens: 500 },
    ]);
    const resumedSurgeon = await invokeAgySurgeon(
      { worktreePath: wtDir, model: 'gemini-pro-orchestrator-neon', effort: 'default', prompt: 'fix', resumeConversationId: 'surgeon-dir2', timeoutMs: 5000, env: joinedEnv },
      {
        executablePath: 'fake-agy',
        spawnImpl: createFakeSpawn(() => {
          writeTranscript(dir2, 'surgeon-dir2', [
            { step_index: 0, type: 'PLANNER_RESPONSE', model: 'gemini-pro-orchestrator-neon', input_tokens: 5_000, cache_read_tokens: 10_000, output_tokens: 500 },
            { step_index: 1, type: 'PLANNER_RESPONSE', model: 'gemini-pro-orchestrator-neon', input_tokens: 1_200, cache_read_tokens: 800, output_tokens: 120 },
          ]);
          return {
            code: 0,
            stdout: JSON.stringify({ event: 'result', result: { conversation_id: 'surgeon-dir2', structured_output: { summary: 'Resumed', filesTouched: ['src/a.ts'] } } }),
          };
        }),
      },
    );
    expect(resumedSurgeon.usage).toEqual({
      inputTokens: 1_200, cachedInputTokens: 800, outputTokens: 120, conversationId: 'surgeon-dir2', stepRange: [1, 1],
      modelBreakdown: [{ model: 'gemini-pro-orchestrator-neon', inputTokens: 1_200, cachedInputTokens: 800, outputTokens: 120 }],
    });

    // syncWorkspaceConversationUsage scans both dirs and deduplicates overlapping conversationId (dir1 wins)
    const syncRepo = await initTempGitRepo();
    const sDir1 = makeTempDir('crucible-sync-d1-');
    const sDir2 = makeTempDir('crucible-sync-d2-');
    const normSyncRepo = syncRepo.repo.replace(/\\/g, '/');
    writeTranscript(sDir1, 'conv-d1', [
      { step_index: 0, type: 'USER_INPUT', content: `Work in ${normSyncRepo}` },
      { step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-11-19T03:00:00Z', model: 'gemini-flash-worker-agy', input_tokens: 1_000, cache_read_tokens: 0, output_tokens: 100 },
    ]);
    writeTranscript(sDir1, 'conv-dup', [
      { step_index: 0, type: 'USER_INPUT', content: `Work in ${normSyncRepo}` },
      { step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-11-19T03:01:00Z', model: 'gemini-flash-worker-agy', input_tokens: 2_000, cache_read_tokens: 0, output_tokens: 200 },
    ]);
    writeTranscript(sDir2, 'conv-dup', [
      { step_index: 0, type: 'USER_INPUT', content: `Work in ${normSyncRepo}` },
      { step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-11-19T03:01:00Z', model: 'gemini-flash-worker-agy', input_tokens: 99_000, cache_read_tokens: 0, output_tokens: 9_000 },
    ]);
    writeTranscript(sDir2, 'conv-d2', [
      { step_index: 0, type: 'USER_INPUT', content: `Work in ${normSyncRepo}` },
      { step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-11-19T03:02:00Z', model: 'gemini-flash-worker-agy', input_tokens: 3_000, cache_read_tokens: 0, output_tokens: 300 },
    ]);
    const syncDual = syncWorkspaceConversationUsage({
      repoRoot: syncRepo.repo,
      env: { CRUCIBLE_AGY_BRAIN_DIR: `${sDir1}${path.delimiter}${sDir2}` },
      sinceHours: 24,
      config: syncRepo.config,
    });
    expect(syncDual.scanned).toBe(3);
    expect(syncDual.importedCount).toBe(3);
    expect(syncDual.totalNewTokens).toBe(1_100 + 2_200 + 3_300);
  });

  it('classifies workspace transcripts accurately across GENERIC noise, other-repo paths, clean-room audits, and research subagents', async () => {
    const { repo, config } = await initTempGitRepo();
    const otherRepo = makeTempDir('crucible-other-repo-');
    const brainDir = makeTempDir('crucible-cls-brain-');
    const normRepo = repo.replace(/\\/g, '/');
    const normOther = otherRepo.replace(/\\/g, '/');

    // 1. Other-repo transcript whose GENERIC stdout happens to mention repo & worktree slug -> REJECT
    writeTranscript(brainDir, 'conv-generic-other', [
      { step_index: 0, type: 'USER_INPUT', content: `Fix bug in ${normOther}` },
      { step_index: 1, type: 'PLANNER_RESPONSE', model: 'gemini-flash-worker-agy', input_tokens: 1_000, cache_read_tokens: 0, output_tokens: 100, tool_calls: [{ name: 'read_file', args: { Path: `${normOther}/src/app.ts` } }] },
      { step_index: 2, type: 'GENERIC', content: `Test output printed ${normRepo}/.crucible-runtime/worktrees/ghost-slug` },
    ]);

    // 2. SYSTEM_MESSAGE mentions repo (inPrompt=true), but tool_calls majority target otherRepo -> REJECT
    writeTranscript(brainDir, 'conv-majority-other', [
      { step_index: 0, type: 'SYSTEM_MESSAGE', content: `Workspace rules: ${normRepo}/AGENTS.md` },
      { step_index: 1, type: 'PLANNER_RESPONSE', model: 'gemini-flash-worker-agy', input_tokens: 1_000, cache_read_tokens: 0, output_tokens: 100, tool_calls: [
        { name: 'read_file', args: { Path: `${normRepo}/README.md` } },
        { name: 'read_file', args: { Path: `${normOther}/src/a.ts` } },
        { name: 'run_command', args: { Cwd: normOther } },
      ] },
    ]);

    // 3. Clean-room blind auditor prompt -> REJECT
    writeTranscript(brainDir, 'conv-clean-room', [
      { step_index: 0, type: 'USER_INPUT', content: `You are an independent Clean-Room Software Architecture & Correctness Auditor. Inspect ${normRepo}/.crucible-runtime/worktrees/my-slug` },
      { step_index: 1, type: 'PLANNER_RESPONSE', model: 'gemini-4-carbon-high', input_tokens: 2_000, cache_read_tokens: 0, output_tokens: 200 },
    ]);

    // 4. Unanchored worktree path only inside GENERIC stdout -> ignored; classifies as consultation
    writeTranscript(brainDir, 'conv-generic-slug-noise', [
      { step_index: 0, type: 'USER_INPUT', content: `Review ${normRepo}/overview.md` },
      { step_index: 1, type: 'PLANNER_RESPONSE', model: 'gemini-pro-orchestrator-neon', input_tokens: 2_000, cache_read_tokens: 0, output_tokens: 100 },
      { step_index: 2, type: 'GENERIC', content: 'Logs: .crucible-runtime/worktrees/fake-slug/src/x.ts' },
    ]);

    // 5. !inPrompt research subagent whose tool calls exclusively target repoRoot (ignoring ~/.gemini & OS sys paths) -> ACCEPT as consultation
    writeTranscript(brainDir, 'conv-research-subagent', [
      { step_index: 0, type: 'USER_INPUT', content: 'Search for SEED constant and report findings.' },
      { step_index: 1, type: 'PLANNER_RESPONSE', model: 'gemini-flash-worker-agy', input_tokens: 1_500, cache_read_tokens: 500, output_tokens: 150, tool_calls: [
        { name: 'read_file', args: { Path: `${normRepo}/src/seed.ts` } },
        { name: 'find_by_name', args: { SearchPath: `${normRepo}/tests` } },
        { name: 'read_file', args: { Path: 'C:/Users/dev/.gemini/antigravity-cli/skills/SKILL.md' } },
        { name: 'read_file', args: { Path: 'C:/Windows/System32/drivers/etc/hosts' } },
        { name: 'read_file', args: { Path: '/usr/local/share/info' } },
      ] },
    ]);

    // collectWorkspaceConversationUsage collects only the 2 valid transcripts without mutating disk
    const collected = collectWorkspaceConversationUsage({ repoRoot: repo, brainDir, sinceHours: 24, config });
    expect(collected.scanned).toBe(5);
    expect(collected.entries).toHaveLength(2);
    expect(
      collected.entries
        .map((e) => ({ id: e.usage.conversationId, slug: e.slug, role: e.role }))
        .sort((a, b) => a.id!.localeCompare(b.id!)),
    ).toEqual([
      { id: 'conv-generic-slug-noise', slug: 'consultation', role: 'plan' },
      { id: 'conv-research-subagent', slug: 'consultation', role: 'plan' },
    ]);
    const researchEntry = collected.entries.find((e) => e.usage.conversationId === 'conv-research-subagent');
    expect(researchEntry?.artifacts).toEqual(['src', 'tests']);
    expect(researchEntry?.crucibleVersion).toBe(resolveCrucibleRuntimeMeta().crucibleVersion);
    expect(fs.existsSync(path.join(repo, 'docs/usage.jsonl'))).toBe(false);
    expect(fs.existsSync(path.join(repo, COST_REPORT_REL_PATH))).toBe(false);
  });

  it('rejects foreign-repo transcripts with !inPrompt and JSON-quoted Path args even when rootToolHits > otherRepoHits', () => {
    const repo = makeTempDir('crucible-repo-');
    const otherRepo = makeTempDir('crucible-other-repo-');
    const brainDir = makeTempDir('crucible-quoted-other-');
    const normRepo = repo.replace(/\\/g, '/');
    const normOther = otherRepo.replace(/\\/g, '/');

    writeTranscript(brainDir, 'conv-quoted-foreign', [
      { step_index: 0, type: 'USER_INPUT', content: 'Inspect overview.md and compare CLI behavior.' },
      { step_index: 1, type: 'PLANNER_RESPONSE', model: 'gemini-flash-worker-agy', input_tokens: 1_000, cache_read_tokens: 0, output_tokens: 100, tool_calls: [
        { name: 'read_file', args: { Path: JSON.stringify(`${normOther}/overview.md`) } },
        { name: 'read_file', args: { Path: JSON.stringify(`${normRepo}/dist/observability/cost/usage-cost.js`) } },
        { name: 'read_file', args: { TargetFile: JSON.stringify(path.join(repo, 'src', 'cli.ts')) } },
      ] },
    ]);

    writeTranscript(brainDir, 'conv-quoted-foreign-native', [
      { step_index: 0, type: 'USER_INPUT', content: 'Inspect overview.md.' },
      { step_index: 1, type: 'PLANNER_RESPONSE', model: 'gemini-flash-worker-agy', input_tokens: 1_000, cache_read_tokens: 0, output_tokens: 100, tool_calls: [
        { name: 'read_file', args: { Path: JSON.stringify(path.join(otherRepo, 'overview.md')) } },
        { name: 'read_file', args: { Path: JSON.stringify(`${normRepo}/dist/observability/cost/usage-cost.js`) } },
        { name: 'read_file', args: { Path: JSON.stringify(`${normRepo}/src/usage-cost.ts`) } },
      ] },
    ]);

    writeTranscript(brainDir, 'conv-single-quoted-foreign', [
      { step_index: 0, type: 'USER_INPUT', content: 'Check single-quoted tool args.' },
      { step_index: 1, type: 'PLANNER_RESPONSE', model: 'gemini-flash-worker-agy', input_tokens: 1_000, cache_read_tokens: 0, output_tokens: 100, tool_calls: [
        { name: 'read_file', args: { Path: `'${normOther}/overview.md'` } },
        { name: 'read_file', args: { Path: JSON.stringify(`${normRepo}/dist/observability/cost/usage-cost.js`) } },
        { name: 'read_file', args: { Path: JSON.stringify(`${normRepo}/src/cli.ts`) } },
      ] },
    ]);

    const collected = collectWorkspaceConversationUsage({ repoRoot: repo, brainDir, sinceHours: 24 });
    expect(collected.scanned).toBe(3);
    expect(collected.entries).toEqual([]);
  });

  it('classifies Consultation Room partner transcripts and non-path exit_plan_mode/run_command worktree mentions as consultation', () => {
    const repo = makeTempDir('crucible-repo-');
    const brainDir = makeTempDir('crucible-consult-guard-');
    const normRepo = repo.replace(/\\/g, '/');

    writeTranscript(brainDir, 'conv-partner-prompt', [
      { step_index: 0, type: 'USER_INPUT', content: 'You are the Crucible Consultation Room partner for this repository.' },
      { step_index: 1, type: 'PLANNER_RESPONSE', model: 'gemini-pro-orchestrator-neon', input_tokens: 1_500, cache_read_tokens: 500, output_tokens: 150, tool_calls: [
        { name: 'read_file', args: { Path: JSON.stringify(`${normRepo}/.crucible-runtime/worktrees/some-slug/src/a.ts`) } },
      ] },
    ]);

    writeTranscript(brainDir, 'conv-nonpath-args', [
      { step_index: 0, type: 'USER_INPUT', content: `Review ${normRepo}/overview.md` },
      { step_index: 1, type: 'PLANNER_RESPONSE', model: 'gemini-pro-orchestrator-neon', input_tokens: 1_500, cache_read_tokens: 500, output_tokens: 150, tool_calls: [
        { name: 'exit_plan_mode', args: { plan: `Verify ${normRepo}/.crucible-runtime/worktrees/some-slug before merging.` } },
        { name: 'run_command', args: { CommandLine: `git -C ${normRepo}/.crucible-runtime/worktrees/some-slug status`, Cwd: normRepo } },
      ] },
    ]);

    const collected = collectWorkspaceConversationUsage({ repoRoot: repo, brainDir, sinceHours: 24 });
    expect(collected.entries.map((e) => ({ id: e.usage.conversationId, slug: e.slug, role: e.role })).sort((a, b) => a.id!.localeCompare(b.id!))).toEqual([
      { id: 'conv-nonpath-args', slug: 'consultation', role: 'plan' },
      { id: 'conv-partner-prompt', slug: 'consultation', role: 'plan' },
    ]);
  });

  it('classifies real Method A surgeon transcripts with JSON-quoted TOOL_PATH_KEYS as surgeon', () => {
    const repo = makeTempDir('crucible-repo-');
    const brainDir1 = makeTempDir('crucible-surgeon-quoted-1-');
    const brainDir2 = makeTempDir('crucible-surgeon-quoted-2-');
    const normRepo = repo.replace(/\\/g, '/');

    writeTranscript(brainDir1, 'conv-quoted-surgeon', [
      { step_index: 0, type: 'USER_INPUT', content: 'Implement the requested change inside the assigned worktree.' },
      { step_index: 1, type: 'PLANNER_RESPONSE', model: 'gemini-pro-orchestrator-neon', input_tokens: 2_000, cache_read_tokens: 1_000, output_tokens: 200, tool_calls: [
        { name: 'read_file', args: { Path: JSON.stringify(`${normRepo}/.crucible-runtime/worktrees/my-slug/src/a.ts`) } },
      ] },
    ]);
    const res1 = collectWorkspaceConversationUsage({ repoRoot: repo, brainDir: brainDir1, sinceHours: 24 });
    expect(res1.entries).toHaveLength(1);
    expect(res1.entries[0]).toMatchObject({ slug: 'my-slug', role: 'worker' });

    writeTranscript(brainDir2, 'conv-quoted-surgeon-native', [
      { step_index: 0, type: 'USER_INPUT', content: 'Implement fix and run tests.' },
      { step_index: 1, type: 'PLANNER_RESPONSE', model: 'gemini-pro-orchestrator-neon', input_tokens: 2_000, cache_read_tokens: 1_000, output_tokens: 200, tool_calls: [
        { name: 'read_file', args: { Path: JSON.stringify(path.join(repo, '.crucible-runtime', 'worktrees', 'my-slug', 'src', 'a.ts')) } },
        { name: 'find_by_name', args: { SearchPath: `'${normRepo}/.crucible-runtime/worktrees/my-slug/tests'` } },
      ] },
    ]);
    const res2 = collectWorkspaceConversationUsage({ repoRoot: repo, brainDir: brainDir2, sinceHours: 24 });
    expect(res2.entries).toHaveLength(1);
    expect(res2.entries[0]).toMatchObject({ slug: 'my-slug', role: 'worker' });
  });

  it('auto-syncs transcripts on acceptWorktree and discardWorktree, renders ACCEPTED/DISCARDED, and stays idempotent', async () => {
    const { repo, config } = await initTempGitRepo();
    const brain1 = makeTempDir('crucible-auto-b1-');
    const brain2 = makeTempDir('crucible-auto-b2-');
    const env = { ...process.env, CRUCIBLE_AGY_BRAIN_DIR: `${brain1}${path.delimiter}${brain2}` };
    const normRepo = repo.replace(/\\/g, '/');

    // Fresh repo: no docs/usage.jsonl yet
    fs.writeFileSync(path.join(repo, 'specs', 'auto-ok.md'), '# Auto Ok\n- **Feature:** auto-ok-suite\nDeliver ok.');
    fs.writeFileSync(path.join(repo, 'specs', 'sibling-task.md'), '# Sibling\n- **Feature:** sibling-suite\nSibling.');
    fs.writeFileSync(path.join(repo, 'specs', 'auto-bad.md'), '# Auto Bad\n- **Feature:** auto-bad-suite\nBad.');
    await runGit(repo, ['add', 'specs/']);
    await runGit(repo, ['commit', '-m', 'add specs']);

    const wtOk = await startWorktree({ repoRoot: repo, slug: 'auto-ok' });
    fs.writeFileSync(path.join(wtOk.worktreePath, 'src', 'ok.ts'), 'export const OK1 = 1;\nexport const OK2 = 2;\n');
    await runGit(wtOk.worktreePath, ['add', '.']);
    await runGit(wtOk.worktreePath, ['commit', '-m', 'feat(auto-ok): add 2 lines']);

    const wtSib = await startWorktree({ repoRoot: repo, slug: 'sibling-task' });
    fs.writeFileSync(path.join(wtSib.worktreePath, 'src', 'sib.ts'), 'export const SIB = 1;\n');
    await runGit(wtSib.worktreePath, ['add', '.']);
    await runGit(wtSib.worktreePath, ['commit', '-m', 'feat(sibling-task): add 1 line']);

    writeTranscript(brain1, 'conv-consult', [
      { step_index: 0, type: 'USER_INPUT', content: `Coordinate ${normRepo}` },
      { step_index: 1, type: 'PLANNER_RESPONSE', model: 'gemini-pro-orchestrator-neon', input_tokens: 10_000, cache_read_tokens: 40_000, output_tokens: 1_000, tool_calls: [{ name: 'invoke_subagent', args: {} }] },
    ]);
    writeTranscript(brain2, 'conv-auto-ok', [
      { step_index: 0, type: 'USER_INPUT', content: `Work in ${normRepo}/.crucible-runtime/worktrees/auto-ok.` },
      { step_index: 1, type: 'PLANNER_RESPONSE', model: 'gemini-pro-orchestrator-neon', input_tokens: 20_000, cache_read_tokens: 80_000, output_tokens: 2_000 },
    ]);
    writeTranscript(brain2, 'conv-sibling', [
      { step_index: 0, type: 'USER_INPUT', content: `Work in ${normRepo}/.crucible-runtime/worktrees/sibling-task.` },
      { step_index: 1, type: 'PLANNER_RESPONSE', model: 'gemini-pro-orchestrator-neon', input_tokens: 50_000, cache_read_tokens: 0, output_tokens: 5_000 },
    ]);

    // acceptWorktree auto-syncs auto-ok + consultation, ignores sibling-task, renders ACCEPTED (not ACTIVE), updates overview.md, and commits cleanly
    await acceptWorktree({ repoRoot: repo, slug: 'auto-ok', env });
    expect(await runGit(repo, ['status', '--short'])).toBe('');
    const ledgerAfterAccept = readLedgerEntries(repo);
    expect(ledgerAfterAccept.some((e) => e.kind === 'usage' && e.slug === 'auto-ok' && e.role === 'worker')).toBe(true);
    expect(ledgerAfterAccept.some((e) => e.kind === 'usage' && e.slug === 'consultation' && e.role === 'plan')).toBe(true);
    expect(ledgerAfterAccept.some((e) => e.kind === 'usage' && e.slug === 'sibling-task')).toBe(false);
    expect(ledgerAfterAccept.some((e) => e.kind === 'lifecycle' && e.event === 'merge' && e.slug === 'auto-ok')).toBe(true);

    const reportMdAfterAccept = fs.readFileSync(path.join(repo, RUNTIME_COST_REPORT_REL_PATH), 'utf8');
    expect(reportMdAfterAccept).toContain('| `auto-ok-suite` | ACCEPTED |');
    expect(reportMdAfterAccept).not.toContain('| `auto-ok-suite` | ACTIVE |');
    expect(computeCostReport(repo, { config, slug: 'auto-ok' }).featureRows[0]?.deliveredLines).toBe(2);

    const overviewAfterAccept = fs.readFileSync(path.join(repo, RUNTIME_OVERVIEW_REL_PATH), 'utf8');
    expect(overviewAfterAccept).toMatch(/- `\d{4}-\d{2}-\d{2}` `¥[\d,]+` \*\*`auto-ok`\*\*/);
    expect(fs.existsSync(path.join(repo, OVERVIEW_FILE_NAME))).toBe(false);
    expect(fs.existsSync(path.join(repo, 'docs/usage.jsonl'))).toBe(false);
    expect(fs.existsSync(path.join(repo, COST_REPORT_REL_PATH))).toBe(false);

    // discardWorktree auto-syncs discarded surgeon usage BEFORE discard lifecycle entry -> DISCARDED with 100% rework
    const wtBad = await startWorktree({ repoRoot: repo, slug: 'auto-bad' });
    fs.writeFileSync(path.join(wtBad.worktreePath, 'src', 'bad.ts'), 'export const BAD = 1;\n');
    await runGit(wtBad.worktreePath, ['add', '.']);
    await runGit(wtBad.worktreePath, ['commit', '-m', 'wip bad']);
    writeTranscript(brain2, 'conv-auto-bad', [
      { step_index: 0, type: 'USER_INPUT', content: `Work in ${normRepo}/.crucible-runtime/worktrees/auto-bad.` },
      { step_index: 1, type: 'PLANNER_RESPONSE', model: 'gemini-pro-orchestrator-neon', input_tokens: 15_000, cache_read_tokens: 5_000, output_tokens: 1_500 },
    ]);

    await discardWorktree({ repoRoot: repo, slug: 'auto-bad', reason: 'Flawed abstraction', env });
    expect(await runGit(repo, ['status', '--short'])).toBe('');
    const badReport = computeCostReport(repo, { config, slug: 'auto-bad' });
    expect(badReport.featureRows[0]?.status).toBe('DISCARDED');
    expect(badReport.totals.reworkRatePct).toBeCloseTo(100, 5);
    const reportMdAfterDiscard = fs.readFileSync(path.join(repo, RUNTIME_COST_REPORT_REL_PATH), 'utf8');
    expect(reportMdAfterDiscard).toContain('| `auto-bad-suite` | DISCARDED |');

    // Accept sibling-task, then verify repeat syncWorkspaceConversationUsage is a complete no-op
    await acceptWorktree({ repoRoot: repo, slug: 'sibling-task', env });
    expect(await runGit(repo, ['status', '--short'])).toBe('');
    const repeatSync = syncWorkspaceConversationUsage({ repoRoot: repo, env, sinceHours: 24, config });
    expect(repeatSync.importedCount).toBe(0);
    expect(repeatSync.backfilledLifecycleCount).toBe(0);

    // Inline-recorded conversationId without stepRange must NOT be double-counted by import or sync
    recordUsageEntry(repo, {
      slug: 'inline-feat', role: 'run', provider: 'agy', model: 'gemini-pro-orchestrator-neon',
      usage: { inputTokens: 2_000, cachedInputTokens: 0, outputTokens: 200, conversationId: 'conv-inline-dup' },
    }, config);
    writeTranscript(brain1, 'conv-inline-dup', [
      { step_index: 0, type: 'USER_INPUT', content: `Inline task in ${normRepo}` },
      { step_index: 1, type: 'PLANNER_RESPONSE', model: 'gemini-pro-orchestrator-neon', input_tokens: 2_000, cache_read_tokens: 0, output_tokens: 200 },
    ]);
    expect(importConversationUsage({ repoRoot: repo, conversationId: 'conv-inline-dup', env, config }).imported).toBe(false);
    expect(syncWorkspaceConversationUsage({ repoRoot: repo, env, sinceHours: 24, config }).importedCount).toBe(0);
  });

  it('does not classify unregistered orphan worktree directories as ACTIVE in computeCostReport', async () => {
    const { repo, config } = await initTempGitRepo();
    await startWorktree({ repoRoot: repo, slug: 'live-wt', initSpec: true });

    const orphanSlugs = ['orphan-accepted', 'orphan-discarded', 'orphan-logged'] as const;
    for (const slug of orphanSlugs) {
      fs.mkdirSync(path.join(repo, '.crucible-runtime', 'worktrees', slug, 'node_modules'), { recursive: true });
    }

    const baseUsage = (slug: string, id: string) => ({
      id,
      kind: 'usage' as const,
      timestamp: '2026-12-01T00:00:00Z',
      slug,
      feature: slug,
      role: 'run' as const,
      provider: 'agy' as const,
      model: 'gemini-pro-orchestrator-neon',
      billing: 'subscription' as const,
      rework: false,
      usage: { inputTokens: 1_000, cachedInputTokens: 0, outputTokens: 100 },
    });

    const gitReport = computeCostReport(repo, {
      config,
      entries: [
        baseUsage('orphan-accepted', 'u-acc'),
        { id: 'l-acc', kind: 'lifecycle', timestamp: '2026-12-01T00:01:00Z', event: 'merge', slug: 'orphan-accepted', feature: 'orphan-accepted', deliveredLines: 5 },
        baseUsage('orphan-discarded', 'u-disc'),
        { id: 'l-disc', kind: 'lifecycle', timestamp: '2026-12-01T00:01:00Z', event: 'cancel', slug: 'orphan-discarded', feature: 'orphan-discarded', reason: 'test' },
        baseUsage('orphan-logged', 'u-log'),
        baseUsage('live-wt', 'u-live'),
      ],
    });
    const statusByFeature = new Map(gitReport.featureRows.map((r) => [r.feature, r.status]));
    expect(statusByFeature.get('orphan-accepted')).toBe('ACCEPTED');
    expect(statusByFeature.get('orphan-discarded')).toBe('DISCARDED');
    expect(statusByFeature.get('orphan-logged')).toBe('LOGGED');
    expect(statusByFeature.get('live-wt')).toBe('ACTIVE');

    const nonGitDir = makeTempDir('crucible-cost-nongit-');
    fs.mkdirSync(path.join(nonGitDir, '.crucible-runtime', 'worktrees', 'nongit-orphan', 'node_modules'), { recursive: true });
    fs.mkdirSync(path.join(nonGitDir, '.crucible-runtime', 'worktrees', 'nongit-with-git'), { recursive: true });
    fs.writeFileSync(path.join(nonGitDir, '.crucible-runtime', 'worktrees', 'nongit-with-git', '.git'), 'gitdir: fake\n', 'utf8');
    const nonGitReport = computeCostReport(nonGitDir, {
      config,
      skipArtifactGitStats: true,
      entries: [
        baseUsage('nongit-orphan', 'u-ng-orphan'),
        baseUsage('nongit-with-git', 'u-ng-git'),
      ],
    });
    const nonGitStatus = new Map(nonGitReport.featureRows.map((r) => [r.feature, r.status]));
    expect(nonGitStatus.get('nongit-orphan')).toBe('LOGGED');
    expect(nonGitStatus.get('nongit-with-git')).toBe('ACTIVE');
  });
});
