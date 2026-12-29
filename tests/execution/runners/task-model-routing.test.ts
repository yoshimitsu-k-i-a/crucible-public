import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { assertSafeProfileName, DEFAULT_CONFIG, loadConfig } from '../../../src/config.js';
import { runCli, VALUE_FLAGS } from '../../../src/cli.js';
import { decodeSurgeonConversationId, DEFAULT_SURGEON_TIMEOUT_MS, encodeSurgeonConversationId, extractSpecModelHints, formatForgeDigest, getForgeCodexHomeRelPath, isLikelyValidAgyModelId, MAX_FORGE_DIGEST_LINES, resolveSurgeonTarget, resolveSurgeonTimeoutMs, runForgeTask } from '../../../src/execution/forge/forge.js';
import { readTaskStatus } from '../../../src/infrastructure/database/state-snapshot.js';
import type { CrucibleConfig, ProviderKind, TaskComplexity, TrialRecord } from '../../../src/types.js';
import { readLedgerEntries, type UsageLedgerEntry } from '../../../src/observability/cost/usage-cost.js';
import { runGit } from '../../../src/execution/worktree/git-client.js';
import { cleanupTempDirs, createCachedGitRepoFactory, REPO_ROOT } from '../../helpers/git-repo-fixture.js';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'crucible-mr-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function buildDefaultConfig(configOverride?: Partial<CrucibleConfig>): CrucibleConfig {
  return {
    ...structuredClone(DEFAULT_CONFIG),
    ...configOverride,
    verifyCommands: configOverride?.verifyCommands ?? [{ name: 'test', command: 'node test-runner.mjs' }],
  };
}

const mrRepoFactory = createCachedGitRepoFactory({
  prefix: 'crucible-mr-repo-',
  userName: 'Crucible Routing Test',
  userEmail: 'routing@crucible.local',
  populate: (repo) => {
    const config = buildDefaultConfig();
    fs.writeFileSync(
      path.join(repo, 'package.json'),
      JSON.stringify({ name: 'routing-demo', version: '0.1.0', type: 'module', scripts: { test: 'node test-runner.mjs' } }),
    );
    fs.writeFileSync(path.join(repo, 'crucible.config.json'), JSON.stringify(config, null, 2));
    fs.writeFileSync(path.join(repo, '.gitignore'), 'node_modules/\n.crucible-runtime/\n');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'tests'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'specs'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'seed.ts'), 'export const SEED = 1;\n');
    fs.writeFileSync(
      path.join(repo, 'tests', 'seed.test.ts'),
      'import { expect, it } from "vitest";\nimport { SEED } from "../src/seed.js";\nit("seed", () => expect(SEED).toBe(1));\n',
    );
    fs.writeFileSync(
      path.join(repo, 'test-runner.mjs'),
      [
        "import * as fs from 'node:fs';",
        "import * as nodeModule from 'node:module';",
        "if (fs.existsSync('src/one.ts')) {",
        "  const src = fs.readFileSync('src/one.ts', 'utf8');",
        "  let outputText;",
        "  if (typeof nodeModule.stripTypeScriptTypes === 'function') {",
        "    outputText = nodeModule.stripTypeScriptTypes(src);",
        "  } else {",
        "    const { default: ts } = await import('typescript');",
        "    outputText = ts.transpileModule(src, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText;",
        "  }",
        "  const mod = await import('data:text/javascript;base64,' + Buffer.from(outputText, 'utf8').toString('base64'));",
        "  if (mod.ONE !== 1) { console.error('Expected ONE === 1, got ' + mod.ONE); process.exit(1); }",
        "}",
      ].join('\n') + '\n',
    );
  },
});

async function createTempGitRepo(configOverride?: Partial<CrucibleConfig>): Promise<{ repo: string; config: CrucibleConfig }> {
  const repo = await mrRepoFactory.cloneRepo();
  tempDirs.push(repo);
  const config = buildDefaultConfig(configOverride);
  if (configOverride !== undefined) {
    fs.writeFileSync(path.join(repo, 'crucible.config.json'), JSON.stringify(config, null, 2));
    await runGit(repo, ['add', 'crucible.config.json']);
    await runGit(repo, ['commit', '-m', 'override config']);
  }
  return { repo, config };
}

afterEach(() => {
  cleanupTempDirs(tempDirs);
});

afterAll(() => {
  mrRepoFactory.dispose();
});

describe('task-model-routing config, spec hints, and surgeon target resolution', () => {
  it('loads root models config, preserves legacy configs without models, and rejects malformed models entries', () => {
    const rootCfg = loadConfig(REPO_ROOT);
    expect(rootCfg.maxTaskNetLines).toBe(0);
    expect(rootCfg.worker).toEqual({ provider: 'agy', model: 'gemini-4-neon-low', effort: 'low' });
    expect(rootCfg.models).toEqual({
      scout: { provider: 'agy', model: 'gemini-4-neon-low', effort: 'low' },
      quick: { provider: 'agy', model: 'gemini-4-neon-low', effort: 'low' },
      chat: { provider: 'agy', model: 'gemini-4-neon-low', effort: 'low' },
      ask: { provider: 'agy', model: 'gemini-4-neon-low', effort: 'low' },
      moderator: { provider: 'agy', model: 'gemini-4-neon-low', effort: 'low' },
      workerProfiles: {
        simple: { provider: 'agy', model: 'gemini-4-neon-low', effort: 'low', timeoutMs: 720_000 },
        standard: { provider: 'agy', model: 'gemini-4-neon-low', effort: 'low', timeoutMs: 900_000 },
        complex: { provider: 'agy', model: 'gemini-4-neon-low', effort: 'low', timeoutMs: 1_800_000 },
        astra: { provider: 'codex', model: 'gpt-6.3-astra', effort: 'low', timeoutMs: 1_800_000 },
        opus: { provider: 'claude', model: 'claude-opus-5-6', effort: 'low', timeoutMs: 1_800_000 },
        fable: { provider: 'claude', model: 'claude-fable-5-2', effort: 'high', timeoutMs: 1_800_000 },
      },
    });
    expect(rootCfg.evaluators.find((e) => e.id === 'codex')).toEqual({
      id: 'codex',
      label: 'Codex GPT-6.3 Astra Ultra',
      provider: 'codex',
      model: 'gpt-6.3-astra',
      effort: 'ultra',
      required: false,
      quotaExempt: true,
      optIn: true,
    });
    expect(rootCfg.evaluators.find((e) => e.id === 'claude')).toEqual({
      id: 'claude',
      label: 'Claude Code Fable 5.2 High',
      provider: 'claude',
      model: 'claude-fable-5-2',
      effort: 'high',
      required: false,
      quotaExempt: true,
      optIn: true,
    });

    const dir = makeTempDir();
    const cfgPath = path.join(dir, 'crucible.config.json');
    fs.writeFileSync(cfgPath, JSON.stringify({
      schemaVersion: 'crucible-config-v1',
      worker: { provider: 'agy', model: 'gemini-pro-orchestrator-neon', effort: 'default' },
      evaluators: DEFAULT_CONFIG.evaluators,
    }));
    const legacy = loadConfig(dir);
    expect(legacy.models).toBeUndefined();
    expect(legacy.worker.timeoutMs).toBeUndefined();

    fs.writeFileSync(cfgPath, JSON.stringify({
      worker: { provider: 'agy', model: 'm1', effort: 'default', timeoutMs: 650_000 },
      models: {
        quick: { provider: 'agy', model: 'm2', effort: 'medium', timeoutMs: 300_000 },
        ask: { provider: 'codex', model: 'gpt-6.3-astra', effort: 'ultra', timeoutMs: 420_000 },
        moderator: { provider: 'claude', model: 'claude-fable-5-2', effort: 'high', timeoutMs: 480_000 },
        workerProfiles: {
          astra: { provider: 'codex', model: 'gpt-6.3-astra', effort: 'high', timeoutMs: 1_800_000 },
          fable: { provider: 'claude', model: 'claude-fable-5-2', effort: 'high' },
        },
      },
    }));
    const withTimeouts = loadConfig(dir);
    expect(withTimeouts.worker.timeoutMs).toBe(650_000);
    expect(withTimeouts.models?.quick?.timeoutMs).toBe(300_000);
    expect(withTimeouts.models?.ask).toEqual({ provider: 'codex', model: 'gpt-6.3-astra', effort: 'ultra', timeoutMs: 420_000 });
    expect(withTimeouts.models?.moderator).toEqual({ provider: 'claude', model: 'claude-fable-5-2', effort: 'high', timeoutMs: 480_000 });
    expect(withTimeouts.models?.workerProfiles?.['astra']).toEqual({ provider: 'codex', model: 'gpt-6.3-astra', effort: 'high', timeoutMs: 1_800_000 });
    expect(withTimeouts.models?.workerProfiles?.['fable']).toEqual({ provider: 'claude', model: 'claude-fable-5-2', effort: 'high' });
    expect(assertSafeProfileName('astra')).toBe('astra');
    for (const badName of ['Bad Name', '../evil', 'constructor', 'prototype', '__proto__']) {
      expect(() => assertSafeProfileName(badName)).toThrow();
    }

    const invalidCases: string[] = [
      JSON.stringify({ models: 'bad' }),
      JSON.stringify({ models: { triage: 'bad' } }),
      JSON.stringify({ models: { quick: { provider: 'openai', model: 'x', effort: 'medium' } } }),
      JSON.stringify({ models: { quick: { provider: 'agy', model: '', effort: 'medium' } } }),
      JSON.stringify({ models: { quick: { provider: 'agy', model: 'm1', effort: 'medium', timeoutMs: 0 } } }),
      JSON.stringify({ models: { quick: { provider: 'agy', model: 'm1', effort: 'medium', timeoutMs: 1.5 } } }),
      JSON.stringify({ models: { chat: { provider: 'agy', model: 'm1', effort: '   ' } } }),
      ...(['consult', 'moderator'] as const).flatMap((slot) => [
        JSON.stringify({ models: { [slot]: 'bad' } }),
        JSON.stringify({ models: { [slot]: { provider: 'openai', model: 'm1', effort: 'high' } } }),
        JSON.stringify({ models: { [slot]: { provider: 'codex', model: '', effort: 'high' } } }),
        JSON.stringify({ models: { [slot]: { provider: 'codex', model: 'm1', effort: ' ' } } }),
        JSON.stringify({ models: { [slot]: { provider: 'codex', model: 'm1', effort: 'high', timeoutMs: 0 } } }),
        JSON.stringify({ models: { [slot]: { provider: 'codex', model: 'm1', effort: 'high', timeoutMs: 1.5 } } }),
        JSON.stringify({ models: { [slot]: { provider: 'codex', model: 'm1', effort: 'high', timeoutMs: -1 } } }),
      ]),
      JSON.stringify({ models: { workerProfiles: [] } }),
      JSON.stringify({ models: { workerProfiles: { 'Bad Name': { provider: 'agy', model: 'm1', effort: 'default' } } } }),
      JSON.stringify({ models: { workerProfiles: { '../evil': { provider: 'agy', model: 'm1', effort: 'default' } } } }),
      JSON.stringify({ models: { workerProfiles: { constructor: { provider: 'agy', model: 'm1', effort: 'default' } } } }),
      JSON.stringify({ models: { workerProfiles: { prototype: { provider: 'agy', model: 'm1', effort: 'default' } } } }),
      '{"models":{"surgeonProfiles":{"__proto__":{"provider":"agy","model":"m1","effort":"default"}}}}',
      JSON.stringify({ models: { workerProfiles: { simple: { provider: 'invalid', model: 'm1', effort: 'default' } } } }),
      JSON.stringify({ models: { workerProfiles: { simple: { provider: 'agy', model: 'm1', effort: 'default', timeoutMs: -1 } } } }),
      JSON.stringify({ worker: { provider: 'agy', model: 'm1', effort: 'default', timeoutMs: 0 } }),
      JSON.stringify({ worker: { provider: 'agy', model: 'm1', effort: 'default', timeoutMs: '60000' } }),
    ];
    for (const bad of invalidCases) {
      fs.writeFileSync(cfgPath, bad);
      expect(() => loadConfig(dir), bad).toThrow();
    }
  });

  it('extracts optional complexity, model, and effort hints from specs/*.md and handles legacy/missing specs', () => {
    const dir = makeTempDir();
    expect(extractSpecModelHints(dir, 'missing')).toEqual({});

    fs.mkdirSync(path.join(dir, 'specs'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'specs', 'legacy.md'), '# Legacy Spec\n\n- **Feature:** legacy\n\n## Goal\nDo work.\n');
    expect(extractSpecModelHints(dir, 'legacy')).toEqual({});

    fs.writeFileSync(
      path.join(dir, 'specs', 'bold.md'),
      [
        '# Spec Bold',
        '- **Complexity:** SIMPLE',
        '- **Model:** `gemini-4-argon-medium`',
        '- **Effort:** Medium',
      ].join('\n'),
    );
    expect(extractSpecModelHints(dir, 'bold')).toEqual({
      complexity: 'simple',
      model: 'gemini-4-argon-medium',
      effort: 'medium',
    });

    fs.writeFileSync(
      path.join(dir, 'specs', 'plain.md'),
      [
        '# Spec Plain',
        'Complexity: complex',
        'Model: claude-opus-5-5-high',
        'Effort: high',
      ].join('\n'),
    );
    expect(extractSpecModelHints(dir, 'plain')).toEqual({
      complexity: 'complex',
      model: 'claude-opus-5-5-high',
      effort: 'high',
    });

    fs.writeFileSync(
      path.join(dir, 'specs', 'bad-hints.md'),
      [
        '# Spec Bad',
        '- **Complexity:** mega',
        '- **Model:** ../evil',
        '- **Effort:** turbo',
      ].join('\n'),
    );
    expect(extractSpecModelHints(dir, 'bad-hints')).toEqual({});
  });

  it('resolves surgeon target across all 5 precedence levels cleanly', () => {
    const cfgWithProfiles: CrucibleConfig = {
      ...structuredClone(DEFAULT_CONFIG),
      worker: { provider: 'agy', model: 'config-std-surgeon', effort: 'high' },
      models: {
        workerProfiles: {
          simple: { provider: 'agy', model: 'custom-argon', effort: 'low' },
          standard: { provider: 'agy', model: 'custom-neon', effort: 'default' },
          complex: { provider: 'agy', model: 'custom-carbon', effort: 'default' },
        },
      },
    };
    const cfgNoProfiles: CrucibleConfig = {
      ...structuredClone(DEFAULT_CONFIG),
      worker: { provider: 'agy', model: 'fallback-std-model', effort: 'high' },
    };

    // 1. CLI --model highest precedence (orchestrator -> 'default', non-orchestrator -> config.worker.effort)
    expect(resolveSurgeonTarget({
      config: cfgWithProfiles,
      specHints: { complexity: 'simple', model: 'spec-model', effort: 'medium' },
      cliComplexity: 'complex',
      cliModel: 'gemini-pro-orchestrator-custom',
    })).toEqual({
      provider: 'agy', model: 'gemini-pro-orchestrator-custom', effort: 'default', complexity: 'complex', source: 'cli-model',
    });
    expect(resolveSurgeonTarget({
      config: cfgWithProfiles,
      specHints: { model: 'spec-model', effort: 'medium' },
      cliModel: 'gemini-4-argon-medium',
    })).toEqual({
      provider: 'agy', model: 'gemini-4-argon-medium', effort: 'high', complexity: 'standard', source: 'cli-model',
    });
    expect(resolveSurgeonTarget({
      config: cfgWithProfiles,
      cliModel: 'gemini-4-argon-medium',
      cliEffort: 'medium',
    })).toEqual({
      provider: 'agy', model: 'gemini-4-argon-medium', effort: 'medium', complexity: 'standard', source: 'cli-model',
    });

    // 2. Spec - **Model:** precedence
    expect(resolveSurgeonTarget({
      config: cfgWithProfiles,
      specHints: { complexity: 'simple', model: 'claude-opus-5-5-high', effort: 'max' },
      cliComplexity: 'complex',
    })).toEqual({
      provider: 'agy', model: 'claude-opus-5-5-high', effort: 'max', complexity: 'complex', source: 'spec-model',
    });
    expect(resolveSurgeonTarget({
      config: cfgWithProfiles,
      specHints: { model: 'gemini-pro-orchestrator-argon' },
    })).toEqual({
      provider: 'agy', model: 'gemini-pro-orchestrator-argon', effort: 'default', complexity: 'standard', source: 'spec-model',
    });
    expect(resolveSurgeonTarget({
      config: cfgWithProfiles,
      specHints: { model: 'gemini-4-argon-medium', effort: 'low' },
      cliEffort: 'high',
    })).toEqual({
      provider: 'agy', model: 'gemini-4-argon-medium', effort: 'high', complexity: 'standard', source: 'spec-model',
    });

    // 3. CLI --complexity precedence (configured profile + built-in fallback)
    expect(resolveSurgeonTarget({
      config: cfgWithProfiles,
      specHints: { complexity: 'complex' },
      cliComplexity: 'simple',
    })).toEqual({
      provider: 'agy', model: 'custom-argon', effort: 'low', complexity: 'simple', source: 'cli-complexity',
    });
    expect(resolveSurgeonTarget({ config: cfgNoProfiles, cliComplexity: 'simple' })).toEqual({
      provider: 'agy', model: 'fallback-std-model', effort: 'high', complexity: 'simple', source: 'cli-complexity',
    });
    expect(resolveSurgeonTarget({ config: cfgNoProfiles, cliComplexity: 'standard' })).toEqual({
      provider: 'agy', model: 'fallback-std-model', effort: 'high', complexity: 'standard', source: 'cli-complexity',
    });
    expect(resolveSurgeonTarget({ config: cfgNoProfiles, cliComplexity: 'complex' })).toEqual({
      provider: 'agy', model: 'fallback-std-model', effort: 'high', complexity: 'complex', source: 'cli-complexity',
    });

    // 4. Spec - **Complexity:** precedence
    expect(resolveSurgeonTarget({
      config: cfgWithProfiles,
      specHints: { complexity: 'complex' },
    })).toEqual({
      provider: 'agy', model: 'custom-carbon', effort: 'default', complexity: 'complex', source: 'spec-complexity',
    });
    expect(resolveSurgeonTarget({
      config: cfgNoProfiles,
      specHints: { complexity: 'simple' },
    })).toEqual({
      provider: 'agy', model: 'fallback-std-model', effort: 'high', complexity: 'simple', source: 'spec-complexity',
    });

    // 5. Fallback default & invalid agy shorthand spec hint guard
    expect(resolveSurgeonTarget({ config: cfgNoProfiles })).toEqual({
      provider: 'agy', model: 'fallback-std-model', effort: 'high', complexity: 'standard', source: 'default',
    });
    expect(isLikelyValidAgyModelId('gemini-pro-orchestrator-neon-xhigh')).toBe(true);
    expect(isLikelyValidAgyModelId('orchestrator-claude-opus-5-5-high')).toBe(true);
    expect(isLikelyValidAgyModelId('gemini-api:gemini-2.5-pro')).toBe(true);
    expect(isLikelyValidAgyModelId('custom:my-model')).toBe(true);
    for (const bad of ['', 'pro', 'flash', 'opus', 'sonnet', '-pro', 'pro-']) {
      expect(isLikelyValidAgyModelId(bad), bad).toBe(false);
    }
    expect(resolveSurgeonTarget({
      config: cfgWithProfiles,
      specHints: { complexity: 'complex', model: 'pro' },
    })).toEqual({
      provider: 'agy', model: 'custom-carbon', effort: 'default', complexity: 'complex', source: 'spec-complexity', ignoredSpecModel: 'pro',
    });
    expect(resolveSurgeonTarget({
      config: cfgWithProfiles,
      specHints: { model: 'pro' },
      cliModel: 'pro',
    })).toEqual({
      provider: 'agy', model: 'pro', effort: 'high', complexity: 'standard', source: 'cli-model',
    });
  });

  it('routes runForgeTask + forge-fix with spec/CLI overrides, guards invalid spec model hints, and formats digest cleanly', async () => {
    const rootCfg = loadConfig(REPO_ROOT);
    const { repo, config } = await createTempGitRepo(rootCfg.models ? { models: rootCfg.models } : undefined);

    // Spec with Complexity: simple and invalid shorthand Model: pro -> warns and routes to gemini-pro-orchestrator-neon-medium
    fs.writeFileSync(
      path.join(repo, 'specs', 'simple-fix.md'),
      '# Spec simple-fix\n- **Feature:** simple-fix\n- **Complexity:** simple\n- **Model:** pro\n\nAdd ONE=1.',
    );
    await runGit(repo, ['add', 'specs/simple-fix.md']);
    await runGit(repo, ['commit', '-m', 'add simple-fix spec']);

    const calls: Array<{ model: string; effort: string; resume?: string }> = [];
    const progressLines: string[] = [];
    let attempt = 0;
    const resSimple = await runForgeTask({
      repoRoot: repo,
      slug: 'simple-fix',
      config,
      maxFixes: 1,
      progressMode: 'phase',
      onProgress: (line) => progressLines.push(line),
      surgeonFn: async (req) => {
        attempt += 1;
        calls.push({ model: req.model, effort: req.effort, ...(req.resumeConversationId ? { resume: req.resumeConversationId } : {}) });
        fs.writeFileSync(
          path.join(req.worktreePath, 'src', 'one.ts'),
          attempt === 1 ? 'export const ONE = 99;\n' : 'export const ONE = 1;\n',
        );
        fs.writeFileSync(
          path.join(req.worktreePath, 'tests', 'one.test.ts'),
          'import { expect, it } from "vitest";\nimport { ONE } from "../src/one.js";\nit("one", () => expect(ONE).toBe(1));\n',
        );
        return {
          summary: `attempt ${attempt}`,
          filesTouched: ['src/one.ts'],
          conversationId: 'conv-simple',
          usage: { inputTokens: 100, cachedInputTokens: 200, outputTokens: 50 },
        };
      },
    });

    expect(calls).toEqual([
      { model: 'gemini-4-neon-low', effort: 'low' },
      { model: 'gemini-4-neon-low', effort: 'low', resume: 'conv-simple' },
    ]);
    expect(progressLines.some((l) => l.includes('ignoring invalid agy spec model hint "pro"'))).toBe(true);
    expect(resSimple.canMerge).toBe(true);
    expect(resSimple.digest).toContain('Surgeon [simple/gemini-4-neon-low]: attempt 2');
    expect(resSimple.digest.split(/\r?\n/).length).toBeLessThanOrEqual(MAX_FORGE_DIGEST_LINES);

    const ledgerEntries = readLedgerEntries(repo).filter((e): e is UsageLedgerEntry => e.kind === 'usage' && e.slug === 'simple-fix');
    expect(ledgerEntries).toHaveLength(2);
    expect(ledgerEntries.map((e) => ({ role: e.role, model: e.model, complexity: e.complexity }))).toEqual([
      { role: 'run', model: 'gemini-4-neon-low', complexity: 'simple' },
      { role: 'run-fix', model: 'gemini-4-neon-low', complexity: 'simple' },
    ]);

    // CLI override overrides spec complexity/model
    const cliCalls: Array<{ model: string; effort: string }> = [];
    const resOverride = await runForgeTask({
      repoRoot: repo,
      slug: 'simple-fix',
      config,
      complexity: 'complex',
      model: 'gemini-4-carbon-high',
      effort: 'high',
      surgeonFn: async (req) => {
        cliCalls.push({ model: req.model, effort: req.effort });
        fs.writeFileSync(path.join(req.worktreePath, 'src', 'two.ts'), 'export const TWO = 2;\n');
        return {
          summary: 'override ok',
          filesTouched: ['src/two.ts'],
          conversationId: 'conv-override',
          usage: { inputTokens: 80, cachedInputTokens: 0, outputTokens: 20 },
        };
      },
    });
    expect(cliCalls).toEqual([{ model: 'gemini-4-carbon-high', effort: 'high' }]);
    expect(resOverride.digest).toContain('Surgeon [complex/gemini-4-carbon-high]: override ok');

    // Multi-provider routing: codex dispatches to surgeonRunners.codex and claude dispatches to surgeonRunners.claude; unknown provider throws not supported
    const codexCalls: Array<{ provider?: ProviderKind; codexHomeDir?: string; resume?: string }> = [];
    const codexProgress: string[] = [];
    let codexAttempt = 0;
    const codexCfg: CrucibleConfig = {
      ...config,
      models: {
        ...config.models,
        workerProfiles: {
          ...config.models?.workerProfiles,
          astra: { provider: 'codex', model: 'gpt-6.3-astra', effort: 'high', timeoutMs: 1_800_000 },
        },
      },
    };
    const resCodex = await runForgeTask({
      repoRoot: repo,
      slug: 'simple-fix',
      config: codexCfg,
      profile: 'astra',
      maxFixes: 1,
      progressMode: 'phase',
      onProgress: (line) => codexProgress.push(line),
      surgeonRunners: {
        codex: async (req) => {
          codexAttempt += 1;
          codexCalls.push({
            ...(req.provider ? { provider: req.provider } : {}),
            ...(req.codexHomeDir ? { codexHomeDir: req.codexHomeDir } : {}),
            ...(req.resumeConversationId ? { resume: req.resumeConversationId } : {}),
          });
          fs.writeFileSync(path.join(req.worktreePath, 'src', 'one.ts'), codexAttempt === 1 ? 'export const ONE = 2;\n' : 'export const ONE = 1;\n');
          return {
            summary: `codex attempt ${codexAttempt}`,
            filesTouched: ['src/one.ts'],
            conversationId: 'thread-astra-1',
            usage: { inputTokens: 120, cachedInputTokens: 40, outputTokens: 30 },
          };
        },
      },
    });
    expect(codexCalls).toEqual([
      { provider: 'codex', codexHomeDir: path.join(repo, getForgeCodexHomeRelPath('simple-fix')) },
      { provider: 'codex', codexHomeDir: path.join(repo, getForgeCodexHomeRelPath('simple-fix')), resume: 'thread-astra-1' },
    ]);
    expect(codexProgress.some((l) => l.includes('start: simple-fix (astra/simple/codex:gpt-6.3-astra)'))).toBe(true);
    expect(resCodex.digest).toContain('Surgeon [astra/simple/codex:gpt-6.3-astra]: codex attempt 2');
    expect(readTaskStatus(repo, 'simple-fix')?.lastConversationId).toBe('codex:thread-astra-1');
    const codexLedger = readLedgerEntries(repo).filter((e): e is UsageLedgerEntry => e.kind === 'usage' && e.slug === 'simple-fix' && e.provider === 'codex');
    expect(codexLedger).toHaveLength(2);

    const claudeCalls: Array<{ provider?: ProviderKind; codexHomeDir?: string; resume?: string; model: string; effort: string }> = [];
    let claudeAttempt = 0;
    const resClaude = await runForgeTask({
      repoRoot: repo,
      slug: 'simple-fix',
      config: rootCfg.models ? { ...config, models: rootCfg.models } : config,
      profile: 'fable',
      maxFixes: 1,
      maxResumes: 5,
      surgeonRunners: {
        claude: async (req) => {
          claudeAttempt += 1;
          claudeCalls.push({
            ...(req.provider ? { provider: req.provider } : {}),
            ...(req.codexHomeDir ? { codexHomeDir: req.codexHomeDir } : {}),
            ...(req.resumeConversationId ? { resume: req.resumeConversationId } : {}),
            model: req.model,
            effort: req.effort,
          });
          fs.writeFileSync(path.join(req.worktreePath, 'src', 'one.ts'), claudeAttempt === 1 ? 'export const ONE = 2;\n' : 'export const ONE = 1;\n');
          return {
            summary: `claude attempt ${claudeAttempt}`,
            filesTouched: ['src/one.ts'],
            conversationId: 'claude-sess-1',
            observedModel: 'claude-fable-5-2',
            usage: { inputTokens: 90, cachedInputTokens: 30, outputTokens: 25 },
          };
        },
      },
    });
    expect(claudeCalls).toEqual([
      { provider: 'claude', model: 'claude-fable-5-2', effort: 'xhigh' },
      { provider: 'claude', resume: 'claude-sess-1', model: 'claude-fable-5-2', effort: 'xhigh' },
    ]);
    expect(resClaude.digest).toContain('Surgeon [fable/simple/claude:claude-fable-5-2]: claude attempt 2');
    expect(readTaskStatus(repo, 'simple-fix')?.lastConversationId).toBe('claude:claude-sess-1');
    const claudeLedger = readLedgerEntries(repo).filter((e): e is UsageLedgerEntry => e.kind === 'usage' && e.slug === 'simple-fix' && e.provider === 'claude');
    expect(claudeLedger).toHaveLength(2);

    const unknownCfg: CrucibleConfig = {
      ...config,
      models: { workerProfiles: { simple: { provider: 'unknown-provider' as ProviderKind, model: 'm', effort: 'high' } } },
    };
    await expect(runForgeTask({ repoRoot: repo, slug: 'simple-fix', config: unknownCfg })).rejects.toThrow(/not supported/);

    // formatForgeDigest keeps backward compatibility for 5/6/7-arg calls
    const legacyDigest = formatForgeDigest(
      null as TrialRecord | null,
      'legacy summary',
      resSimple.verification,
      'simple-fix',
      'abcdef123',
    );
    expect(legacyDigest).toContain('Surgeon: legacy summary');
  });

  it('validates CLI forge --complexity/--model flags and prints Models summary in doctor', () => {
    const cliJs = path.join(REPO_ROOT, 'dist', 'cli.js');
    const dir = makeTempDir('crucible-cli-mr-');
    const fakeAgy = path.join(dir, process.platform === 'win32' ? 'fake-agy.cmd' : 'fake-agy');
    fs.writeFileSync(fakeAgy, process.platform === 'win32' ? '@echo off\n' : '#!/bin/sh\n', 'utf8');
    if (process.platform !== 'win32') fs.chmodSync(fakeAgy, 0o755);

    const runCli = (args: string[], cwd = dir) =>
      spawnSync(process.execPath, [cliJs, ...args], {
        cwd,
        encoding: 'utf8',
        env: { ...process.env, CRUCIBLE_AGY_PATH: fakeAgy },
      });

    // diagnose on root repo (has models) prints Models summary including named profiles
    const docRoot = runCli(['diagnose', '--repo', REPO_ROOT]);
    expect(docRoot.status).toBe(0);
    expect(docRoot.stdout).toContain('Models: triage=gemini-4-neon-low/low | consultation=gemini-4-neon-low/low | consult=gemini-4-neon-low/low | moderator=gemini-4-neon-low/low | surgeon.simple=gemini-4-neon-low/low | surgeon.standard=gemini-4-neon-low/low | surgeon.complex=gemini-4-neon-low/low | surgeon.astra=codex:gpt-6.3-astra/low | surgeon.fable=claude:claude-fable-5-2/high | surgeon.opus=claude:claude-opus-5-6/low');

    // diagnose on legacy repo (no models) omits Models line
    fs.writeFileSync(path.join(dir, 'crucible.config.json'), JSON.stringify({ maxProductionLines: 5000 }));
    const docLegacy = runCli(['diagnose', '--repo', dir]);
    expect(docLegacy.status).toBe(0);
    expect(docLegacy.stdout).not.toContain('Models:');

    // run CLI validation
    const badComp = runCli(['run', 'demo-slug', '--complexity', 'invalid', '--repo', dir]);
    expect(badComp.status).not.toBe(0);
    expect(badComp.stderr).toContain('Invalid --complexity');

    const missingComp = runCli(['run', 'demo-slug', '--repo', dir, '--complexity']);
    expect(missingComp.status).not.toBe(0);
    expect(missingComp.stderr).toContain('Invalid --complexity');

    const emptyModel = runCli(['run', 'demo-slug', '--model', '', '--repo', dir]);
    expect(emptyModel.status).not.toBe(0);
    expect(emptyModel.stderr).toContain('--model requires a non-empty value');

    for (const [args, expectedErr] of [
      [['run', 'demo-slug', '--profile', '--repo', dir], '--profile requires a non-empty profile name'],
      [['run', 'demo-slug', '--profile=', '--repo', dir], '--profile requires a non-empty profile name'],
      [['run', 'demo-slug', '--profile', 'constructor', '--repo', dir], 'reserved name'],
      [['run', 'demo-slug', '--provider', 'openai', '--repo', dir], 'Invalid --provider'],
      [['run', 'demo-slug', '--provider', '--repo', dir], 'Invalid --provider'],
    ] as const) {
      const res = runCli([...args]);
      expect(res.status, args.join(' ')).not.toBe(0);
      expect(res.stderr, args.join(' ')).toContain(expectedErr);
    }
  });

  it('resolves named profiles, --provider overrides, and profile-linked timeouts', () => {
    const cfg: CrucibleConfig = {
      ...structuredClone(DEFAULT_CONFIG),
      worker: { provider: 'agy', model: 'std-agy', effort: 'high', timeoutMs: 1_111_000 },
      models: {
        workerProfiles: {
          simple: { provider: 'agy', model: 'simple-agy', effort: 'medium', timeoutMs: 720_000 },
          standard: { provider: 'agy', model: 'std-agy', effort: 'xhigh', timeoutMs: 1_200_000 },
          astra: { provider: 'codex', model: 'gpt-6.3-astra', effort: 'high', timeoutMs: 1_800_000 },
          'astra-notime': { provider: 'codex', model: 'gpt-6.3-astra', effort: 'medium' },
        },
      },
    };

    const cases: Array<{
      name: string;
      input: Parameters<typeof resolveSurgeonTarget>[0];
      expected: ReturnType<typeof resolveSurgeonTarget>;
    }> = [
      {
        name: 'named profile sets provider, model, effort, profile, source=cli-profile',
        input: { config: cfg, cliProfile: 'astra', specHints: { complexity: 'complex', model: 'ignored-spec' } },
        expected: { provider: 'codex', model: 'gpt-6.3-astra', effort: 'high', complexity: 'complex', profile: 'astra', source: 'cli-profile' },
      },
      {
        name: 'tier profile via --profile sets matching complexity and profile',
        input: { config: cfg, cliProfile: 'simple' },
        expected: { provider: 'agy', model: 'simple-agy', effort: 'medium', complexity: 'simple', profile: 'simple', source: 'cli-profile' },
      },
      {
        name: 'named profile allows --model/--effort/--provider overrides',
        input: { config: cfg, cliProfile: 'astra', cliProvider: 'agy', cliModel: 'gemini-pro-orchestrator-neon-xhigh' },
        expected: { provider: 'agy', model: 'gemini-pro-orchestrator-neon-xhigh', effort: 'default', complexity: 'standard', profile: 'astra', source: 'cli-profile' },
      },
      {
        name: '--provider + --model works without --profile',
        input: { config: cfg, cliProvider: 'codex', cliModel: 'gpt-6.3-astra', cliComplexity: 'complex' },
        expected: { provider: 'codex', model: 'gpt-6.3-astra', effort: 'high', complexity: 'complex', source: 'cli-model' },
      },
    ];
    for (const c of cases) {
      expect(resolveSurgeonTarget(c.input), c.name).toEqual(c.expected);
    }

    for (const [input, errPat] of [
      [{ config: cfg, cliProfile: 'missing' }, /Unknown surgeon profile "missing"/],
      [{ config: cfg, cliProfile: 'constructor' }, /Unknown surgeon profile "constructor"/],
      [{ config: cfg, cliProfile: '__proto__' }, /Unknown surgeon profile "__proto__"/],
      [{ config: cfg, cliProfile: 'astra', cliProvider: 'agy' }, /--provider "agy" requires --model when overriding profile "astra"/],
      [{ config: cfg, cliProvider: 'codex' }, /--provider "codex" requires --model/],
      [{ config: cfg, cliProvider: 'codex', specHints: { model: 'gemini-4-carbon-high' } }, /--provider "codex" requires --model/],
    ] as Array<[Parameters<typeof resolveSurgeonTarget>[0], RegExp]>) {
      expect(() => resolveSurgeonTarget(input)).toThrow(errPat);
    }

    expect(resolveSurgeonTimeoutMs({ config: cfg, complexity: 'simple', profile: 'astra' })).toBe(1_800_000);
    expect(resolveSurgeonTimeoutMs({ config: cfg, complexity: 'simple', profile: 'astra-notime' })).toBe(720_000);
    expect(resolveSurgeonTimeoutMs({ config: cfg, complexity: 'simple', profile: 'astra', env: { CRUCIBLE_TIMEOUT_MS: '300000' } })).toBe(300_000);
  });

  it('guards cross-provider --resume via prefixed conversation IDs and forwards --profile/--provider in CLI', async () => {
    expect(encodeSurgeonConversationId('agy', 'conv-1')).toBe('conv-1');
    expect(encodeSurgeonConversationId('agy', 'codex:weird')).toBe('agy:codex:weird');
    expect(encodeSurgeonConversationId('codex', 'thread-1')).toBe('codex:thread-1');
    expect(encodeSurgeonConversationId('claude', 'sess-1')).toBe('claude:sess-1');
    expect(encodeSurgeonConversationId('codex', '  ')).toBeNull();
    expect(decodeSurgeonConversationId('conv-1')).toEqual({ provider: 'agy', sessionId: 'conv-1' });
    expect(decodeSurgeonConversationId('codex:thread-1')).toEqual({ provider: 'codex', sessionId: 'thread-1' });
    expect(decodeSurgeonConversationId('claude:sess-1')).toEqual({ provider: 'claude', sessionId: 'sess-1' });
    expect(decodeSurgeonConversationId('codex:   ')).toBeNull();

    expect(VALUE_FLAGS).toContain('--profile');
    expect(VALUE_FLAGS).toContain('--provider');
    let helpOut = '';
    expect(await runCli(['--help'], { writeOut: (t) => { helpOut += t; } })).toBe(0);
    expect(helpOut).toContain('[--profile <name>] [--provider agy|codex|claude]');

    const { repo, config } = await createTempGitRepo({
      models: {
        workerProfiles: {
          simple: { provider: 'agy', model: 'gemini-pro-orchestrator-neon-medium', effort: 'medium', timeoutMs: 720_000 },
          standard: { provider: 'agy', model: 'gemini-pro-orchestrator-neon-xhigh', effort: 'xhigh', timeoutMs: 1_200_000 },
          astra: { provider: 'codex', model: 'gpt-6.3-astra', effort: 'high', timeoutMs: 1_800_000 },
          fable: { provider: 'claude', model: 'claude-fable-5-2', effort: 'high', timeoutMs: 1_800_000 },
        },
      },
    });
    fs.writeFileSync(path.join(repo, 'specs', 'xprov.md'), '# XProv\n- **Complexity:** simple\nAdd `src/one.ts` with `export const ONE = 1;`.');
    await runGit(repo, ['add', 'specs/xprov.md']);
    await runGit(repo, ['commit', '-m', 'add xprov spec']);

    // Turn 1: interrupted agy run persists unprefixed agy conversation ID
    await expect(
      runForgeTask({
        repoRoot: repo,
        slug: 'xprov',
        config,
        maxFixes: 0,
        surgeonRunners: {
          agy: async (req) => {
            req.onProgress?.({ kind: 'init', conversationId: 'conv-agy-1' });
            fs.writeFileSync(path.join(req.worktreePath, 'src', 'one.ts'), 'export const ONE = 99;\n');
            throw new Error('agy interrupted');
          },
        },
      }),
    ).rejects.toThrow(/agy interrupted/);
    expect(readTaskStatus(repo, 'xprov')?.lastConversationId).toBe('conv-agy-1');

    // Turn 2: resuming with --profile astra (codex) must NOT pass conv-agy-1 and must re-inject Context Pack
    const codexTurn1Reqs: Array<{ resume?: string; prompt: string }> = [];
    const codexSwitchProgress: string[] = [];
    await expect(
      runForgeTask({
        repoRoot: repo,
        slug: 'xprov',
        config,
        profile: 'astra',
        resume: true,
        maxFixes: 0,
        progressMode: 'phase',
        onProgress: (l) => codexSwitchProgress.push(l),
        surgeonRunners: {
          codex: async (req) => {
            codexTurn1Reqs.push({ ...(req.resumeConversationId ? { resume: req.resumeConversationId } : {}), prompt: req.prompt });
            fs.writeFileSync(path.join(req.worktreePath, 'src', 'one.ts'), 'export const ONE = 99;\n');
            return { summary: 'codex partial', filesTouched: ['src/one.ts'], conversationId: 'thread-codex-1' };
          },
        },
      }),
    ).resolves.toMatchObject({ canMerge: false });
    expect(codexTurn1Reqs[0]?.resume).toBeUndefined();
    expect(codexTurn1Reqs[0]?.prompt).toContain('Auto Context Pack');
    expect(codexSwitchProgress.some((l) => l.includes('provider switched on resume (agy -> codex)'))).toBe(true);
    expect(readTaskStatus(repo, 'xprov')?.lastConversationId).toBe('codex:thread-codex-1');

    // Turn 3: subsequent codex resume strips prefix and passes raw thread-codex-1
    let resumedRawThread: string | undefined;
    const finalRes = await runForgeTask({
      repoRoot: repo,
      slug: 'xprov',
      config,
      profile: 'astra',
      resume: true,
      maxResumes: 5,
      surgeonRunners: {
        codex: async (req) => {
          resumedRawThread = req.resumeConversationId;
          fs.writeFileSync(path.join(req.worktreePath, 'src', 'one.ts'), 'export const ONE = 1;\n');
          return { summary: 'codex fixed', filesTouched: ['src/one.ts'], conversationId: 'thread-codex-1' };
        },
      },
    });
    expect(resumedRawThread).toBe('thread-codex-1');
    expect(finalRes.canMerge).toBe(true);

    // Turn 4: switching agy <-> claude isolates resume IDs
    await expect(
      runForgeTask({
        repoRoot: repo,
        slug: 'xprov',
        config,
        profile: 'simple',
        resume: true,
        maxFixes: 0,
        maxResumes: 6,
        surgeonRunners: {
          agy: async (req) => {
            fs.writeFileSync(path.join(req.worktreePath, 'src', 'one.ts'), 'export const ONE = 99;\n');
            throw new Error('agy broken again');
          },
        },
      }),
    ).rejects.toThrow(/agy broken again/);
    let claudeResumedId: string | undefined = 'sentinel';
    const claudeAfterAgy = await runForgeTask({
      repoRoot: repo,
      slug: 'xprov',
      config,
      profile: 'fable',
      resume: true,
      maxResumes: 7,
      surgeonRunners: {
        claude: async (req) => {
          claudeResumedId = req.resumeConversationId;
          fs.writeFileSync(path.join(req.worktreePath, 'src', 'one.ts'), 'export const ONE = 1;\n');
          return { summary: 'claude fixed', filesTouched: ['src/one.ts'], conversationId: 'claude-xprov-1' };
        },
      },
    });
    expect(claudeResumedId).toBeUndefined();
    expect(claudeAfterAgy.canMerge).toBe(true);
    expect(readTaskStatus(repo, 'xprov')?.lastConversationId).toBe('claude:claude-xprov-1');

    // Switching claude -> agy also isolates resume ID
    let agyAfterClaudeResumeId: string | undefined = 'sentinel';
    await runForgeTask({
      repoRoot: repo,
      slug: 'xprov',
      config,
      profile: 'simple',
      resume: true,
      maxResumes: 8,
      surgeonRunners: {
        agy: async (req) => {
          agyAfterClaudeResumeId = req.resumeConversationId;
          fs.writeFileSync(path.join(req.worktreePath, 'src', 'one.ts'), 'export const ONE = 1;\n');
          return { summary: 'agy fixed', filesTouched: ['src/one.ts'], conversationId: 'conv-agy-2' };
        },
      },
    });
    expect(agyAfterClaudeResumeId).toBeUndefined();

    // CLI forwarding of --profile / --provider and watchdog calculation
    let forwarded: Record<string, unknown> | undefined;
    let armedTimeout = 0;
    const cliCode = await runCli(['run', 'xprov', '--profile', 'astra', '--provider', 'codex', '--model', 'gpt-6.3-astra', '--repo', repo], {
      armWatchdog: (ms) => { armedTimeout = ms; },
      runForge: async (p) => {
        forwarded = p as unknown as Record<string, unknown>;
        return finalRes;
      },
      writeOut: () => {},
      writeErr: () => {},
    });
    expect(cliCode).toBe(0);
    expect(forwarded?.['profile']).toBe('astra');
    expect(forwarded?.['provider']).toBe('codex');
    expect(forwarded?.['model']).toBe('gpt-6.3-astra');
    expect(armedTimeout).toBeGreaterThanOrEqual(3 * 1_800_000 + 300_000);
  });

  it('resolves complexity-linked surgeon timeouts across all 5 precedence levels and passes them in runForgeTask', async () => {
    expect(DEFAULT_SURGEON_TIMEOUT_MS).toEqual({ simple: 720_000, standard: 1_200_000, complex: 1_800_000 });
    const baseCfg = structuredClone(DEFAULT_CONFIG);

    // 1. CRUCIBLE_TIMEOUT_MS env override beats everything; invalid env falls through
    const withAll: CrucibleConfig = {
      ...baseCfg,
      evaluatorTimeoutMs: 600_000,
      worker: { ...baseCfg.worker, timeoutMs: 1_111_000 },
      models: { workerProfiles: { complex: { provider: 'agy', model: 'm', effort: 'default', timeoutMs: 2_222_000 } } },
    };
    expect(resolveSurgeonTimeoutMs({ config: withAll, complexity: 'complex', env: { CRUCIBLE_TIMEOUT_MS: '450000' } })).toBe(450_000);
    expect(resolveSurgeonTimeoutMs({ config: withAll, complexity: 'complex', env: { CRUCIBLE_TIMEOUT_MS: '0' } })).toBe(2_222_000);

    // 2. Profile timeoutMs -> 3. surgeon.timeoutMs -> 4. custom evaluatorTimeoutMs (!== 900_000) -> 5. complexity defaults
    expect(resolveSurgeonTimeoutMs({ config: withAll, complexity: 'complex' })).toBe(2_222_000);
    expect(resolveSurgeonTimeoutMs({ config: withAll, complexity: 'standard' })).toBe(1_111_000);
    const customEvalCfg: CrucibleConfig = { ...baseCfg, evaluatorTimeoutMs: 500_000 };
    expect(resolveSurgeonTimeoutMs({ config: customEvalCfg, complexity: 'complex' })).toBe(500_000);
    expect(resolveSurgeonTimeoutMs({ config: baseCfg, complexity: 'simple' })).toBe(720_000);
    expect(resolveSurgeonTimeoutMs({ config: baseCfg, complexity: 'standard' })).toBe(1_200_000);
    expect(resolveSurgeonTimeoutMs({ config: baseCfg, complexity: 'complex' })).toBe(1_800_000);

    const rootCfg = loadConfig(REPO_ROOT);
    const { repo, config } = await createTempGitRepo(rootCfg.models ? { models: rootCfg.models } : undefined);
    fs.writeFileSync(path.join(repo, 'specs', 'timeout-route.md'), '# Timeout Route\n- **Complexity:** simple\nAdd x.');
    await runGit(repo, ['add', 'specs/timeout-route.md']);
    await runGit(repo, ['commit', '-m', 'add spec']);

    const cleanEnv: NodeJS.ProcessEnv = { ...process.env };
    delete cleanEnv['CRUCIBLE_TIMEOUT_MS'];
    const seenTimeouts: number[] = [];
    await runForgeTask({
      repoRoot: repo,
      slug: 'timeout-route',
      config,
      env: cleanEnv,
      surgeonFn: async (req) => {
        seenTimeouts.push(req.timeoutMs);
        fs.writeFileSync(path.join(req.worktreePath, 'src', 'tr.ts'), 'export const TR = 1;\n');
        return { summary: 'ok', filesTouched: ['src/tr.ts'], conversationId: 'conv-tr-1' };
      },
    });
    await runForgeTask({
      repoRoot: repo,
      slug: 'timeout-route',
      config,
      complexity: 'complex',
      env: cleanEnv,
      surgeonFn: async (req) => {
        seenTimeouts.push(req.timeoutMs);
        fs.writeFileSync(path.join(req.worktreePath, 'src', 'tr2.ts'), 'export const TR2 = 2;\n');
        return { summary: 'ok2', filesTouched: ['src/tr2.ts'], conversationId: 'conv-tr-1' };
      },
    });
    expect(seenTimeouts).toEqual([720_000, 1_800_000]);
  });
});
