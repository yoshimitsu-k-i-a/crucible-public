import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { assertSafeRelPath, assertSafeSlug, DEFAULT_CONFIG, getDefaultEvaluators, loadConfig, normalizeInspectorMcpToolRule, normalizeWinPath, parseConfig, resolveForgeConfig } from '../../../src/config.js';
import { readTaskStatus, renderOverviewMarkdown, updateTaskOverview } from '../../../src/infrastructure/database/state-snapshot.js';
import type { CrucibleConfig, VerifyEvidenceReceipt } from '../../../src/types.js';
import { buildVerifyStepEnv, buildSanitizedBlackboxEnv, computeTaskNetProductionLines, countProductionLines, executeBlackboxTestFile, formatStepFailureDetail, isBuildVerifyCommandName, isProductionFileRel, isTestVerifyCommandName, resolvePromotedFullVerifySteps, runWorkspaceBuild, summarizeFailureLine, tryEvaluateTrivialNodeExitCommand, verifyWorkspace } from '../../../src/verification/evidence/verifier.js';
import { canReleaseUnresolvedVerifyFailure, hasFastTierSkippedStep, isSameVerifyTargetState, resolveVerifyWorktreeJudgment } from '../../../src/verification/evidence/verify-judgment.js';
import { editVerificationTrigger, verificationPlan } from '../../../src/verification/evidence/verification-plan.js';

function readVerifyEvidenceReceipt(repoRoot: string, slug: string): VerifyEvidenceReceipt | undefined {
  const p = path.join(repoRoot, '.crucible-runtime', 'verify-evidence', `${slug}.json`);
  return fs.existsSync(p) ? (JSON.parse(fs.readFileSync(p, 'utf8')) as VerifyEvidenceReceipt) : undefined;
}
import { recordUsageEntry } from '../../../src/observability/cost/usage-cost.js';
import { acceptWorktree, runGit, startWorktree, verifyWorktreeTask, withVerifyLock } from '../../../src/execution/worktree/worktree.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crucible-cfg-'));
  tempDirs.push(dir);
  return dir;
}

function unlinkLinks(dir: string): void {
  if (!fs.existsSync(dir)) return;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isSymbolicLink()) try { fs.unlinkSync(full); } catch { fs.rmdirSync(full); }
    else if (e.isDirectory()) unlinkLinks(full);
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    unlinkLinks(d);
    fs.rmSync(d, { recursive: true, force: true });
  }
});

describe('verification trigger plans', () => {
  const unit = { name: 'unit', field: 'skipWhenOnly', paths: ['src\\one.ts'] };
  const source = JSON.stringify({
    verifyCommands: [
      { name: 'build', command: 'compile' },
      { name: 'unit', command: 'run "quoted" }],{', whenChanged: ['src/**'] },
      { name: 'slow', command: 'test', tier: 'full', whenChanged: ['tests/**'] },
    ],
    inspector: { capturePresets: ['src', 'tests'].map(id => ({
      id, command: 'capture', review: { changedGlobs: [id + '/**'], views: [{ target: 'a.png', output: 'b.png' }] },
    })) },
  });
  const before = parseConfig(JSON.parse(source));
  it('selects separately and together, with test promotion, mixed exclusions and visual conflicts', () => {
    const after = parseConfig(JSON.parse(editVerificationTrigger(source, unit)));
    const { triggers, checks } = verificationPlan(before, after, ['.\\src\\one.ts', 'tests/new.test.ts']);
    expect(checks).toHaveLength(3);
    expect(checks[0]?.before.fast).toEqual(['build', 'unit']);
    expect(checks.map(c => c.after)).toEqual([
      { fast: ['build'], full: ['build'], visual: ['src'] },
      { fast: ['build', 'slow'], full: ['build', 'slow'], visual: ['tests'] },
      { fast: ['build', 'unit', 'slow'], full: ['build', 'unit', 'slow'], visual: ['src', 'tests'] },
    ]);
    expect(triggers).toContainEqual({ ...unit, paths: ['src/one.ts'] });
    expect(triggers).not.toContainEqual(expect.objectContaining({ name: 'build', field: 'skipWhenOnly' }));
    expect(verificationPlan(before, before, []).checks).toEqual([]);
    expect(verificationPlan(DEFAULT_CONFIG, DEFAULT_CONFIG, ['x']).checks[0]?.after.full).toEqual([]);
  });

  it('restricts visual edits to one preset and preserves unrelated formatting', () => {
    const original = '\uFEFF' + JSON.stringify(JSON.parse(source), null, 2).replace(/\n/g, '\r\n') + '\r\n';
    const output = editVerificationTrigger(original, { name: 'tests', field: 'changedGlobs', paths: ['new/**'] });
    const start = original.lastIndexOf('"tests/**"');
    expect(output).toBe(original.slice(0, start) + original.slice(start).replace('tests/**', 'new/**'));
    const after = parseConfig(JSON.parse(output.slice(1)));
    expect(verificationPlan(before, after, ['new/a.ts']).checks[0]?.after.visual).toEqual(['tests']);
    expect(editVerificationTrigger(editVerificationTrigger(original, unit), { ...unit, paths: [] })).toBe(original);
  });

  it('clears a command trigger and shows the resulting unconditional step', () => {
    const output = editVerificationTrigger(source, { name: 'unit', field: 'whenChanged', paths: [] });
    const after = parseConfig(JSON.parse(output));
    expect(after.verifyCommands?.[1]).not.toHaveProperty('whenChanged');
    expect(verificationPlan(before, after, ['other.ts']).checks[0]?.after.fast).toEqual(['build', 'unit']);
  });

  it('edits the first property of an inline command without reformatting its neighbors', () => {
    const compact = '{"verifyCommands": [{"whenChanged": ["old"], "name": "unit", "command": "run"}]}\n';
    const edit = { name: 'unit', field: 'whenChanged' };
    expect(editVerificationTrigger(compact, { ...edit, paths: [] })).toBe(compact.replace('"whenChanged": ["old"], ', ''));
    const output = editVerificationTrigger(compact, { ...edit, paths: ['src/**', 'tests/**'] });
    expect(JSON.parse(output).verifyCommands[0].whenChanged).toEqual(['src/**', 'tests/**']);
  });

  it('rejects ambiguous targets, arbitrary fields and unsafe paths', () => {
    for (const edit of [{ ...unit, field: 'command' }, { ...unit, name: 'build' }, { ...unit, name: 'missing' },
      { ...unit, command: 'run' }, { ...unit, paths: ['../outside'] }, { name: 'src', field: 'changedGlobs', paths: [] }]) {
      expect(() => editVerificationTrigger(source, edit)).toThrow();
    }
    for (const bad of [source.replace('"slow"', '"unit"'), source.replace('"unit"', '"x","name":"unit"')]) {
      expect(() => editVerificationTrigger(bad, unit)).toThrow();
    }
    for (const files of [['src/*'], ['C:\\x'], ['../x'], Array(33).fill('x')]) {
      expect(() => verificationPlan(before, before, files)).toThrow();
    }
  });
});

describe('config & verifier helpers', () => {
  it('runs tier-sensitive commands under full conditions before treating fast verification as complete', async () => {
    const dir = makeTempDir();
    const run = (tier: 'fast' | 'full', file: string) => verifyWorkspace(dir, {
      maxProductionLines: 0, evaluatorTimeoutMs: 10_000,
      verifyCommands: [
        { name: 'unit', command: `node -e "process.exit(process.env.CRUCIBLE_VERIFY_TIER === 'full' ? 1 : 0)"` },
        { name: 'heavy', command: 'node -e "process.exit(0)"', tier: 'full', whenChanged: ['engine/**'] },
      ],
    }, { tier, changedFiles: [file] });
    for (const tier of ['fast', 'full'] as const) {
      const result = await run(tier, 'audio/sample.ts');
      expect(result.steps.find(s => s.step === 'unit')?.passed).toBe(false);
      expect(result.passed).toBe(false);
    }
    const partial = await run('fast', 'engine/sim.ts');
    expect(partial.passed).toBe(true);
    expect(hasFastTierSkippedStep(partial.steps)).toBe(true);
  });

  it('distinguishes out-of-scope checks from required full checks in fast verification', async () => {
    const dir = makeTempDir();
    const run = (options: Parameters<typeof verifyWorkspace>[2]) => verifyWorkspace(dir, {
      maxProductionLines: 0, evaluatorTimeoutMs: 10_000,
      verifyCommands: [{ name: 'heavy', command: 'node -e "process.exit(0)"', tier: 'full',
        whenChanged: ['engine/**'], skipWhenOnly: ['engine/docs/**'] }],
    }, { tier: 'fast', ...options });
    for (const changedFiles of [['audio/sample.ts'], ['engine/docs/readme.md'], []]) {
      const result = await run({ changedFiles });
      expect(result.steps.find(s => s.step === 'heavy')?.detail).toBe('skipped (no matching changed files)');
      expect(hasFastTierSkippedStep(result.steps)).toBe(false);
    }
    expect(hasFastTierSkippedStep((await run({})).steps)).toBe(true);
    expect(hasFastTierSkippedStep((await run({ changedFiles: ['engine\\sim.ts'] })).steps)).toBe(true);
    const promoted = await run({ changedFiles: ['engine/docs/readme.md'], promoteFullSteps: ['heavy'] });
    expect(promoted.steps.find(s => s.step === 'heavy' && !s.skipped)?.passed).toBe(true);
  });

  it('validates kebab-case slugs and rejects unsafe input', () => {
    expect(assertSafeSlug('audio-synth-v1')).toBe('audio-synth-v1');
    for (const bad of ['', 'Upper', '..', '../etc', 'a/b', 'a\\b', 'foo_bar', '-lead', 'trail-']) {
      expect(() => assertSafeSlug(bad)).toThrow();
    }
  });

  it('loads default config when absent and rejects invalid evaluator or surgeon manifests', () => {
    const dir = makeTempDir();
    expect(loadConfig(dir, {})).toEqual(DEFAULT_CONFIG);
    expect(DEFAULT_CONFIG.worker.model).toBe('gemini-4-neon-low');
    expect(DEFAULT_CONFIG.worker.effort).toBe('low');
    expect(DEFAULT_CONFIG.evaluators[0]?.model).toBe('gemini-4-neon-low');
    expect(DEFAULT_CONFIG.evaluators[0]?.effort).toBe('low');
    expect(DEFAULT_CONFIG.evaluators[0]?.label).toBe('Gemini 4 Neon Low');
    expect(DEFAULT_CONFIG.evaluators[1]?.label).toBe('Codex GPT-6.3 Astra Ultra');
    expect(DEFAULT_CONFIG.evaluators[1]?.model).toBe('gpt-6.3-astra');
    expect(DEFAULT_CONFIG.evaluators[1]?.effort).toBe('ultra');
    expect(DEFAULT_CONFIG.evaluators[2]).toEqual({
      id: 'claude',
      label: 'Claude Code Fable 5.2 High',
      provider: 'claude',
      model: 'claude-fable-5-2',
      effort: 'high',
      required: false,
      quotaExempt: true,
      optIn: true,
    });

    const cfgPath = path.join(dir, 'crucible.config.json');
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        evaluators: [
          { id: 'dup', provider: 'agy', model: 'm1', effort: 'high' },
          { id: 'dup', provider: 'codex', model: 'm2', effort: 'ultra' },
        ],
      }),
    );
    expect(() => loadConfig(dir)).toThrow(/Duplicate evaluator id/);

    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        evaluators: [{ id: 'ev1', provider: 'invalid-provider', model: 'm1', effort: 'high' }],
      }),
    );
    expect(() => loadConfig(dir)).toThrow(/provider must be agy, codex, or claude/);

    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        worker: { provider: 'invalid-surgeon', model: 'm1', effort: 'high' },
        evaluators: [{ id: 'ev1', provider: 'agy', model: 'm1', effort: 'high' }],
      }),
    );
    expect(() => loadConfig(dir)).toThrow(/worker\.provider must be agy, codex, or claude/);

    const parsed = parseConfig({
      models: { scout: { provider: 'agy', model: 'gemini-pro-orchestrator-neon-medium', effort: 'medium', timeoutMs: 120000 } },
      run: { defaultReview: true, verifyTier: 'fast', scout: { enabled: true, timeoutMs: 90000, maxContextPackTokens: 8000 } },
      reviewProfiles: {
        simple: { mode: 'audit', model: 'gemini-pro-orchestrator-neon-medium', effort: 'medium' },
        complex: { mode: 'both', effort: 'xhigh' },
      },
    });
    expect(parsed.models?.scout?.timeoutMs).toBe(120000);
    expect(resolveForgeConfig(parsed).scout).toEqual({ enabled: true, timeoutMs: 90000, maxContextPackTokens: 8000 });
    expect(parsed.reviewProfiles?.simple).toEqual({ mode: 'audit', model: 'gemini-pro-orchestrator-neon-medium', effort: 'medium' });
    expect(parsed.reviewProfiles?.complex).toEqual({ mode: 'both', effort: 'xhigh' });
    expect(() => parseConfig({ reviewProfiles: { unknown: { mode: 'audit' } } })).toThrow(/reviewProfiles key/);
    expect(() => parseConfig({ reviewProfiles: { simple: { mode: 'invalid' } } })).toThrow(/reviewProfiles\.simple\.mode/);
    expect(() => parseConfig({ run: { scout: { enabled: 'yes' } } })).toThrow(/run\.scout\.enabled/);
    expect(() => parseConfig({ run: { scout: { adaptive: 'yes' } } })).toThrow(/run\.scout\.adaptive/);
    expect(resolveForgeConfig(parseConfig({ run: { scout: { enabled: true, adaptive: true } } })).scout.adaptive).toBe(true);
    expect(parseConfig({ verifyCommands: [{ name: 'a', command: 'echo ok', parallelGroup: 'fast-checks' }] }).verifyCommands?.[0]?.parallelGroup).toBe('fast-checks');
    expect(() => parseConfig({ verifyCommands: [{ name: 'a', command: 'echo ok', parallelGroup: 'bad group!' }] })).toThrow(/parallelGroup/);
  });

  it('runs verifyCommands sharing parallelGroup concurrently while preserving declaration order and failing if any fails', async () => {
    const dir = makeTempDir();
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'pg-test' }));
    const barrierCmd = (self: string, peer: string) =>
      `node -e "const fs=require('node:fs');fs.writeFileSync('${self}','1');const dl=Date.now()+4000;while(!fs.existsSync('${peer}')&&Date.now()<dl){}process.exit(fs.existsSync('${peer}')?0:1)"`;
    const okRes = await verifyWorkspace(dir, {
      maxProductionLines: 0,
      evaluatorTimeoutMs: 10_000,
      verifyCommands: [
        { name: 'first', command: barrierCmd('first.started', 'second.started'), parallelGroup: 'fast' },
        { name: 'second', command: barrierCmd('second.started', 'first.started'), parallelGroup: 'fast' },
        { name: 'after', command: 'node -e "process.exit(0)"' },
      ],
    }, { tier: 'fast' });
    expect(okRes.passed).toBe(true);
    expect(okRes.steps.map((s) => s.step)).toEqual(['first', 'second', 'after']);

    const failRes = await verifyWorkspace(dir, {
      maxProductionLines: 0,
      evaluatorTimeoutMs: 10_000,
      verifyCommands: [
        { name: 'p-ok', command: 'node -e "process.exit(0)"', parallelGroup: 'grp' },
        { name: 'p-fail', command: 'node -e "process.exit(1)"', parallelGroup: 'grp' },
        { name: 'never', command: 'node -e "process.exit(0)"' },
      ],
    }, { tier: 'fast' });
    expect(failRes.passed).toBe(false);
    expect(failRes.steps.map((s) => s.step)).toEqual(['p-ok', 'p-fail']);
  });

  it('counts only non-test production .ts and .js files under src/', () => {
    const dir = makeTempDir();
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'app.ts'), 'export const a = 1;\nexport const b = 2;\n');
    fs.writeFileSync(path.join(dir, 'src', 'helper.js'), 'export const h = 1;\n');
    fs.writeFileSync(path.join(dir, 'src', 'app.test.ts'), 'expect(1).toBe(1);\n');
    fs.writeFileSync(path.join(dir, 'src', 'app.spec.ts'), 'expect(2).toBe(2);\n');
    fs.writeFileSync(path.join(dir, 'src', 'types.d.ts'), 'export type X = number;\n');
    fs.writeFileSync(path.join(dir, 'outside.ts'), 'export const ignored = true;\n');

    expect(countProductionLines(dir)).toEqual({ files: 2, lines: 3 });
  });

  it('normalizes Windows drive casing and resolves paths cleanly across platforms', () => {
    if (process.platform === 'win32') {
      expect(normalizeWinPath('c:\\foo')).toBe('C:\\foo');
      expect(normalizeWinPath('C:\\foo')).toBe('C:\\foo');
    } else {
      const resolved = normalizeWinPath('relative/sub');
      expect(path.isAbsolute(resolved)).toBe(true);
      expect(resolved.endsWith(path.join('relative', 'sub'))).toBe(true);
    }
  });

  it('validates polyglot config fields and rejects unsafe repo-relative paths', () => {
    expect(assertSafeRelPath('src\\Core/Player.cs')).toBe('src/Core/Player.cs');
    expect(assertSafeRelPath('.godot/imported/')).toBe('.godot/imported');
    for (const bad of ['', '   ', '.', './src', '..', '../etc', 'src/../dist', '/etc/passwd', '\\server\\share', 'C:\\repo', 'C:rel', '.git', '.git/hooks', 'a\0b', 'a//b']) {
      expect(() => assertSafeRelPath(bad)).toThrow();
    }

    const dir = makeTempDir();
    const cfgPath = path.join(dir, 'crucible.config.json');
    expect(Object.keys(loadConfig(dir, {}))).toEqual(Object.keys(DEFAULT_CONFIG));

    fs.writeFileSync(cfgPath, JSON.stringify({
      maxProductionLines: 0,
      loc: { roots: ['src', 'scripts'], extensions: ['.cs', '.gd'], excludeDirs: ['bin', 'obj'], excludeSuffixes: ['.generated.cs'] },
      verifyCommands: [{ name: 'build', command: 'echo ok' }],
      worktree: {
        junctions: [{ link: '.godot/mono', target: '.godot-cache/mono' }],
        copyIfMissing: [{ from: '.godot/editor/cache.cfg', to: '.godot/editor/cache.cfg' }],
      },
      auditExcludeGlobs: ['**/*.import', '.godot/**'],
    }));
    const loaded = loadConfig(dir);
    expect(loaded.maxProductionLines).toBe(0);
    expect(loaded.loc?.extensions).toEqual(['.cs', '.gd']);
    expect(loaded.verifyCommands).toEqual([{ name: 'build', command: 'echo ok' }]);
    expect(loaded.worktree?.copyIfMissing).toEqual([{ from: '.godot/editor/cache.cfg', to: '.godot/editor/cache.cfg' }]);
    expect(loaded.auditExcludeGlobs).toEqual(['**/*.import', '.godot/**']);
    expect(loaded.auditIncludeTests).toBeUndefined();
    expect(loaded.integrationMode).toBeUndefined();
    expect(loaded.deferredIntegrationReview).toBeUndefined();

    for (const flag of [true, false]) {
      fs.writeFileSync(cfgPath, JSON.stringify({ auditIncludeTests: flag, deferredIntegrationReview: flag }));
      expect(loadConfig(dir).auditIncludeTests).toBe(flag);
      expect(loadConfig(dir).deferredIntegrationReview).toBe(flag);
    }
    for (const mode of ['streaming', 'atomic'] as const) {
      fs.writeFileSync(cfgPath, JSON.stringify({ integrationMode: mode }));
      expect(loadConfig(dir).integrationMode).toBe(mode);
    }

    const badConfigs = [
      { loc: { roots: ['../outside'] } },
      { loc: { roots: ['/abs'] } },
      { loc: { roots: ['.git'] } },
      { loc: { extensions: ['cs'] } },
      { loc: { excludeDirs: [''] } },
      { loc: { excludeSuffixes: ['a\0b'] } },
      { verifyCommands: [{ name: '', command: 'echo ok' }] },
      { verifyCommands: [{ name: 'step', command: 'echo\0ok' }] },
      { worktree: { junctions: [{ link: 'addons', target: 'addons' }] } },
      { worktree: { junctions: [{ link: 'addons', target: 'addons/gut' }] } },
      { worktree: { junctions: [{ link: 'a/b', target: '../c' }] } },
      { worktree: { copyIfMissing: [{ from: 'C:\\x', to: 'y' }] } },
      { auditExcludeGlobs: [''] },
      { auditIncludeTests: 'true' },
      { auditIncludeTests: 1 },
      { auditIncludeTests: null },
      { integrationMode: 'batch' },
      { integrationMode: 1 },
      { deferredIntegrationReview: 'false' },
      { deferredIntegrationReview: null },
    ];
    for (const bad of badConfigs) {
      fs.writeFileSync(cfgPath, JSON.stringify(bad));
      expect(() => loadConfig(dir)).toThrow();
    }
  });

  it('counts custom roots/extensions/exclusions case-insensitively, skips symlinks, and deduplicates overlapping roots', () => {
    const dir = makeTempDir();
    const external = makeTempDir();
    fs.writeFileSync(path.join(external, 'Linked.cs'), 'class L {\n  void F() {}\n}\n');

    fs.mkdirSync(path.join(dir, 'src', 'sub'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'src', 'bin'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'src', '.git'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'src', '.crucible-runtime'), { recursive: true });

    fs.writeFileSync(path.join(dir, 'src', 'Player.CS'), 'class Player {\n  int hp = 1;\n}\n');
    fs.writeFileSync(path.join(dir, 'src', 'sub', 'World.cs'), 'class World {}\n');
    fs.writeFileSync(path.join(dir, 'src', 'Player.Generated.CS'), '// generated\n// line 2\n');
    fs.writeFileSync(path.join(dir, 'src', 'bin', 'Out.cs'), 'class Bin {}\n');
    fs.writeFileSync(path.join(dir, 'src', '.git', 'Hook.cs'), 'class Git {}\n');
    fs.writeFileSync(path.join(dir, 'src', '.crucible-runtime', 'Tmp.cs'), 'class Rt {}\n');
    fs.writeFileSync(path.join(dir, 'scripts', 'hero.gd'), 'extends Node\nfunc _ready():\n\tpass\n');

    fs.symlinkSync(external, path.join(dir, 'src', 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
    fs.symlinkSync(external, path.join(dir, 'linked-root'), process.platform === 'win32' ? 'junction' : 'dir');

    const res = countProductionLines(dir, {
      roots: ['src', 'src/sub', 'scripts', 'linked-root'],
      extensions: ['.cs', '.GD'],
      excludeDirs: ['bin'],
      excludeSuffixes: ['.generated.cs'],
    });
    expect(res).toEqual({ files: 3, lines: 7 });
  });

  it('runs verifyCommands sequentially with shell quotes, stops on failure, and preserves package.json fallback', async () => {
    const customDir = makeTempDir();
    fs.mkdirSync(path.join(customDir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(customDir, 'src', 'Main.cs'), 'class Main {}\n');

    const marker = path.join(customDir, 'ran.txt');
    const passRes = await verifyWorkspace(customDir, {
      maxProductionLines: 0,
      evaluatorTimeoutMs: 10_000,
      loc: { roots: ['src'], extensions: ['.cs'] },
      verifyCommands: [
        { name: 'step-1', command: `node -e "require('fs').writeFileSync('ran.txt', '1')"` },
        { name: 'step-2', command: `node -e "require('fs').appendFileSync('ran.txt', '2')"` },
      ],
    });
    expect(passRes.passed).toBe(true);
    expect(passRes.steps.map((s) => s.step)).toEqual(['step-1', 'step-2']);
    expect(fs.readFileSync(marker, 'utf8')).toBe('12');

    fs.unlinkSync(marker);
    const failRes = await verifyWorkspace(customDir, {
      maxProductionLines: 0,
      evaluatorTimeoutMs: 10_000,
      verifyCommands: [
        { name: 'fail-step', command: `node -e "console.error('boom'); process.exit(2)"` },
        { name: 'never-runs', command: `node -e "require('fs').writeFileSync('ran.txt', 'bad')"` },
      ],
    });
    expect(failRes.passed).toBe(false);
    expect(failRes.steps.map((s) => s.step)).toEqual(['fail-step']);
    expect(fs.existsSync(marker)).toBe(false);

    const fallbackDir = makeTempDir();
    fs.mkdirSync(path.join(fallbackDir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(fallbackDir, 'src', 'a.ts'), 'export const A = 1;\n');
    fs.writeFileSync(path.join(fallbackDir, 'package.json'), JSON.stringify({
      name: 'npm-fallback',
      scripts: { build: `node -e "require('fs').writeFileSync('built.txt', 'ok')"` },
    }));
    const npmRes = await verifyWorkspace(fallbackDir, { maxProductionLines: 10, evaluatorTimeoutMs: 10_000 });
    expect(npmRes.passed).toBe(true);
    expect(npmRes.steps.map((s) => s.step)).toEqual(['loc-cap', 'build']);
    expect(fs.existsSync(path.join(fallbackDir, 'built.txt'))).toBe(true);
  });

  it('summarizes failure lines without ANSI/stack-frames/broken surrogates and preserves UTF-8 Japanese stderr', async () => {
    expect(summarizeFailureLine('')).toBe('');
    expect(summarizeFailureLine('\x1b[31m   \x1b[0m\n\n')).toBe('');

    const vitestLog = [
      '\x1b[31mError:\x1b[0m',
      '    at Object.<anonymous> (src/foo.ts:10:2)',
      'AssertionError: 日本語テスト失敗 🚀 期待値と一致しません',
      '    at tests/foo.test.ts:22:5',
      'Error:',
    ].join('\n');
    expect(summarizeFailureLine(vitestLog, 60)).toBe('AssertionError: 日本語テスト失敗 🚀 期待値と一致しません');

    // Surrogate-pair safe truncation (🚀 is 2 UTF-16 code units, 1 Unicode code point)
    const emojiLine = `Error: ${'🚀'.repeat(20)}`;
    const truncated = summarizeFailureLine(emojiLine, 12);
    expect(Array.from(truncated)).toHaveLength(12);
    expect(truncated.endsWith('…')).toBe(true);
    expect(truncated).toBe(`Error: ${'🚀'.repeat(4)}…`);
    expect(Buffer.from(truncated, 'utf8').toString('utf8')).toBe(truncated);

    // Fallback to last non-empty line when no error marker matches
    expect(summarizeFailureLine('first line\n  plain final line  \n')).toBe('plain final line');

    // Windows UTF-8 Japanese stderr preservation via verifyWorkspace (verifyCommands + npm script fallback)
    const dir = makeTempDir();
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'a.ts'), 'export const A = 1;\n');
    const jpCmdRes = await verifyWorkspace(dir, {
      maxProductionLines: 10,
      evaluatorTimeoutMs: 10_000,
      verifyCommands: [{ name: 'jp-err', command: `node -e "console.error('致命的エラー: 型が一致しません'); process.exit(1)"` }],
    });
    expect(jpCmdRes.passed).toBe(false);
    expect(jpCmdRes.steps[1]?.detail).toContain('致命的エラー: 型が一致しません');

    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
      name: 'jp-fallback',
      scripts: { test: `node -e "console.error('単体テスト失敗: 日本語出力'); process.exit(1)"` },
    }));
    const jpNpmRes = await verifyWorkspace(dir, { maxProductionLines: 10, evaluatorTimeoutMs: 10_000 });
    expect(jpNpmRes.passed).toBe(false);
    expect(jpNpmRes.steps.find((s) => s.step === 'test')?.detail).toContain('単体テスト失敗: 日本語出力');
  });

  it('validates maxTaskNetLines, allowDisjointRebaseBlindReuse, and verifyCommands tier/whenChanged', async () => {
    const dir = makeTempDir();
    const cfgPath = path.join(dir, 'crucible.config.json');
    fs.writeFileSync(cfgPath, JSON.stringify({
      maxTaskNetLines: 120,
      allowDisjointRebaseReviewReuse: true,
      verifyCommands: [
        { name: 'fast-unit', command: 'echo ok', tier: 'fast' },
        { name: 'godot-sim', command: 'echo sim', tier: 'full', whenChanged: ['src/**/*.cs', 'scripts/*.gd'] },
      ],
    }));
    const loaded = loadConfig(dir);
    expect(loaded.maxTaskNetLines).toBe(120);
    expect(loaded.allowDisjointRebaseReviewReuse).toBe(true);
    expect(loaded.verifyCommands).toEqual([
      { name: 'fast-unit', command: 'echo ok', tier: 'fast' },
      { name: 'godot-sim', command: 'echo sim', tier: 'full', whenChanged: ['src/**/*.cs', 'scripts/*.gd'] },
    ]);

    for (const bad of [
      { maxTaskNetLines: -1 },
      { maxTaskNetLines: 1.5 },
      { maxTaskNetLines: '10' },
      { allowDisjointRebaseReviewReuse: 'yes' },
      { verifyCommands: [{ name: 'a', command: 'echo', tier: 'slow' }] },
      { verifyCommands: [{ name: 'a', command: 'echo', whenChanged: [''] }] },
    ]) {
      fs.writeFileSync(cfgPath, JSON.stringify(bad));
      expect(() => loadConfig(dir)).toThrow();
    }

    expect(isProductionFileRel('src/Core.ts')).toBe(true);
    expect(isProductionFileRel('src/Core.test.ts')).toBe(false);
    expect(isProductionFileRel('src/dist/Gen.ts')).toBe(false);
    expect(isProductionFileRel('docs/readme.md')).toBe(false);

    // Tiering, whenChanged, task-loc-cap, and fast-vs-full worktree verification
    const repo = makeTempDir();
    await runGit(repo, ['init', '-b', 'main']);
    await runGit(repo, ['config', 'user.name', 'Crucible Verifier']);
    await runGit(repo, ['config', 'user.email', 'ver@crucible.local']);
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'base.ts'), 'export const B = 1;\n');
    const cfgObj = {
      ...structuredClone(DEFAULT_CONFIG),
      maxProductionLines: 0,
      maxTaskNetLines: 3,
      verifyCommands: [
        { name: 'fast-step', command: `node -e "require('fs').appendFileSync('steps.log','fast\\n')"`, tier: 'fast' as const },
        { name: 'cs-only', command: `node -e "require('fs').appendFileSync('steps.log','cs\\n')"`, whenChanged: ['**/*.cs'] },
        { name: 'full-sim', command: `node -e "require('fs').appendFileSync('steps.log','full\\n')"`, tier: 'full' as const },
      ],
    };
    fs.writeFileSync(cfgPath.replace(dir, repo), JSON.stringify(cfgObj, null, 2));
    fs.writeFileSync(path.join(repo, '.gitignore'), '.crucible-runtime/\nsteps.log\n');
    await runGit(repo, ['add', '.']);
    await runGit(repo, ['commit', '-m', 'init']);

    const wt = await startWorktree({ repoRoot: repo, slug: 'tiered-task', initSpec: true });
    const stStart = readTaskStatus(repo, 'tiered-task');
    expect(stStart?.startedAt).toBeTruthy();

    fs.writeFileSync(path.join(wt.worktreePath, 'src', 'feature.ts'), 'export const X = 1;\nexport const Y = 2;\n');
    await runGit(wt.worktreePath, ['add', '.']);
    await runGit(wt.worktreePath, ['commit', '-m', 'add 2 lines']);
    expect(await computeTaskNetProductionLines(wt.worktreePath, 'main', cfgObj.loc)).toBe(2);

    // Fast verify skips both full-sim (tier=full) and cs-only (whenChanged mismatch), leaving verifiedSha=null
    const fastRes = await verifyWorktreeTask({ repoRoot: repo, slug: 'tiered-task', config: cfgObj, tier: 'fast' });
    expect(fastRes.passed).toBe(true);
    expect(fastRes.steps.find((s) => s.step === 'task-loc-cap')?.passed).toBe(true);
    expect(fastRes.steps.find((s) => s.step === 'cs-only')?.detail).toBe('skipped (no matching changed files)');
    expect(fastRes.steps.find((s) => s.step === 'full-sim')?.detail).toBe('skipped (tier=full)');
    const stFast = readTaskStatus(repo, 'tiered-task');
    expect(stFast?.phase).toBe('STARTED');
    expect(stFast?.verifiedSha).toBeNull();
    expect(stFast?.note).toBe('高速検証 PASS (accept前にfull検証要)');
    expect(stFast?.startedAt).toBe(stStart?.startedAt);

    // acceptWorktree MUST run full verify because fast skipped tier=full
    await acceptWorktree({ repoRoot: repo, slug: 'tiered-task' });
    expect(fs.existsSync(path.join(repo, 'src', 'feature.ts'))).toBe(true);

    // Verify task-loc-cap rejection + VERIFY_FAILED >= 2 early-discard nudge in overview.md
    const wt2 = await startWorktree({ repoRoot: repo, slug: 'bloat-task', initSpec: true });
    fs.writeFileSync(path.join(wt2.worktreePath, 'src', 'big.ts'), 'export const A = 1;\nexport const B = 2;\nexport const C = 3;\nexport const D = 4;\n');
    const bloatRes1 = await verifyWorktreeTask({ repoRoot: repo, slug: 'bloat-task', config: cfgObj });
    expect(bloatRes1.passed).toBe(false);
    expect(bloatRes1.steps.find((s) => s.step === 'task-loc-cap')?.passed).toBe(false);
    await verifyWorktreeTask({ repoRoot: repo, slug: 'bloat-task', config: cfgObj });
    const ov = renderOverviewMarkdown(repo);
    expect(ov).toContain('FAIL (2回失敗)');
    expect(ov).toContain('検証失敗が 2 回連続');
    updateTaskOverview(repo, 'bloat-task', { phase: 'VERIFY_FAILED', note: 'manual check' });
    expect(readTaskStatus(repo, 'bloat-task')?.startedAt).toBeTruthy();

    const uncappedRes = await verifyWorkspace(
      wt2.worktreePath,
      { ...cfgObj, maxTaskNetLines: 0, verifyCommands: [{ name: 'ok', command: 'node -e "process.exit(0)"' }] },
      { baseRef: 'main', disableWriteGuard: true },
    );
    expect(uncappedRes.passed).toBe(true);
    expect(uncappedRes.steps.find((s) => s.step === 'task-loc-cap')).toBeUndefined();
  });

  it('requires explicit evaluator quotaFallback and validates optIn rules', () => {
    const dir = makeTempDir();
    const cfgPath = path.join(dir, 'crucible.config.json');

    // Omitting quotaFallback leaves it undefined across agy/gemini, agy/opus, and claude/fable
    fs.writeFileSync(cfgPath, JSON.stringify({
      evaluators: [
        { id: 'antigravity', label: 'Agy', provider: 'agy', model: 'gemini-pro-orchestrator-carbon-high', effort: 'high', required: true, quotaExempt: false },
        { id: 'agy-opus', label: 'Agy Opus', provider: 'agy', model: 'orchestrator-claude-opus-5-5-high', effort: 'high', required: false, quotaExempt: true, optIn: false },
        { id: 'claude', label: 'Claude Fable', provider: 'claude', model: 'claude-fable-5-2', effort: 'high', required: false, quotaExempt: true, optIn: true },
      ],
    }));
    const parsed = loadConfig(dir);
    expect(parsed.evaluators.map((e) => e.quotaFallback)).toEqual([undefined, undefined, undefined]);
    expect(parsed.evaluators.map((e) => e.optIn)).toEqual([undefined, false, true]);
    expect(getDefaultEvaluators(parsed.evaluators).map((e) => e.id)).toEqual(['antigravity', 'agy-opus']);

    // Explicit quotaFallback: null opts out cleanly
    fs.writeFileSync(cfgPath, JSON.stringify({
      evaluators: [
        { id: 'claude', label: 'Agy Opus', provider: 'agy', model: 'orchestrator-claude-opus-5-5-high', effort: 'high', required: false, quotaExempt: true, quotaFallback: null },
      ],
    }));
    expect(loadConfig(dir).evaluators[0]?.quotaFallback).toBeNull();

    // Custom valid quotaFallback object
    fs.writeFileSync(cfgPath, JSON.stringify({
      evaluators: [
        { id: 'claude', label: 'Claude', provider: 'claude', model: 'opus', effort: 'high', required: false, quotaExempt: true, quotaFallback: { provider: 'codex', model: 'gpt-6.1-sol', effort: 'high' } },
      ],
    }));
    expect(loadConfig(dir).evaluators[0]?.quotaFallback).toEqual({ provider: 'codex', model: 'gpt-6.1-sol', effort: 'high' });

    // Rejects malformed quotaFallback values and invalid optIn configurations
    const invalidConfigs: Array<[unknown, RegExp]> = [
      [{ evaluators: [{ id: 'claude', provider: 'claude', model: 'opus', effort: 'high', quotaFallback: 'agy' }] }, /quotaFallback must be an object or null/],
      [{ evaluators: [{ id: 'claude', provider: 'claude', model: 'opus', effort: 'high', quotaFallback: 123 }] }, /quotaFallback must be an object or null/],
      [{ evaluators: [{ id: 'claude', provider: 'claude', model: 'opus', effort: 'high', quotaFallback: { provider: 'invalid', model: 'm', effort: 'high' } }] }, /quotaFallback\.provider/],
      [{ evaluators: [{ id: 'claude', provider: 'claude', model: 'opus', effort: 'high', quotaFallback: { provider: 'agy', model: '', effort: 'high' } }] }, /quotaFallback requires model and effort/],
      [{ evaluators: [{ id: 'claude', provider: 'claude', model: 'opus', effort: 'high', quotaFallback: { provider: 'agy', model: 'claude-opus-5-5-high', effort: ' ' } }] }, /quotaFallback requires model and effort/],
      [{ evaluators: [{ id: 'claude', provider: 'claude', model: 'claude-fable-5-2', effort: 'high', optIn: 'yes' }] }, /optIn must be a boolean/],
      [{ evaluators: [{ id: 'antigravity', provider: 'agy', model: 'm', effort: 'high', required: true, optIn: true }] }, /cannot set both required: true and optIn: true/],
      [{ evaluators: [{ id: 'claude', provider: 'claude', model: 'claude-fable-5-2', effort: 'high', optIn: true }] }, /must declare at least one non-optIn evaluator/],
    ];
    for (const [badCfg, pattern] of invalidConfigs) {
      fs.writeFileSync(cfgPath, JSON.stringify(badCfg));
      expect(() => loadConfig(dir)).toThrow(pattern);
    }
  });

  it('runs runWorkspaceBuild for package.json scripts.build and verifyCommands build steps', async () => {
    const emptyDir = makeTempDir();
    expect(await runWorkspaceBuild(emptyDir, { evaluatorTimeoutMs: 10_000 })).toEqual({
      ran: false,
      passed: true,
      detail: 'no build script in package.json',
    });

    const pkgDir = makeTempDir();
    fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({
      name: 'pkg-build-pass',
      scripts: { build: `node -e "require('fs').writeFileSync('dist-built.txt', 'ok')"` },
    }));
    const pkgPass = await runWorkspaceBuild(pkgDir, { evaluatorTimeoutMs: 10_000 });
    expect(pkgPass).toEqual({ ran: true, passed: true, detail: 'build passed' });
    expect(fs.readFileSync(path.join(pkgDir, 'dist-built.txt'), 'utf8')).toBe('ok');

    fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({
      name: 'pkg-build-fail',
      scripts: { build: `node -e "console.error('build-boom'); process.exit(1)"` },
    }));
    const pkgFail = await runWorkspaceBuild(pkgDir, { evaluatorTimeoutMs: 10_000 });
    expect(pkgFail.ran).toBe(true);
    expect(pkgFail.passed).toBe(false);
    expect(pkgFail.detail).toContain('build-boom');

    const cmdDir = makeTempDir();
    expect(await runWorkspaceBuild(cmdDir, {
      evaluatorTimeoutMs: 10_000,
      verifyCommands: [{ name: 'test', command: 'echo test' }],
    })).toEqual({ ran: false, passed: true, detail: 'no build command configured' });

    const skippedRes = await runWorkspaceBuild(cmdDir, {
      evaluatorTimeoutMs: 10_000,
      verifyCommands: [{ name: 'Build', command: `node -e "require('fs').writeFileSync('cmd.txt', '1')"`, whenChanged: ['src/**/*.ts'] }],
    }, { changedFiles: ['README.md'] });
    expect(skippedRes).toEqual({ ran: false, passed: true, detail: 'skipped (no matching changed files)' });
    expect(fs.existsSync(path.join(cmdDir, 'cmd.txt'))).toBe(false);

    const matchedRes = await runWorkspaceBuild(cmdDir, {
      evaluatorTimeoutMs: 10_000,
      verifyCommands: [{ name: 'build', command: `node -e "require('fs').writeFileSync('cmd.txt', '2')"`, whenChanged: ['src/**/*.ts'] }],
    }, { changedFiles: ['src\\main.ts'] });
    expect(matchedRes).toEqual({ ran: true, passed: true, detail: 'build passed' });
    expect(fs.readFileSync(path.join(cmdDir, 'cmd.txt'), 'utf8')).toBe('2');

    const cmdFail = await runWorkspaceBuild(cmdDir, {
      evaluatorTimeoutMs: 10_000,
      verifyCommands: [{ name: 'build', command: `node -e "console.error('cmd-fail'); process.exit(2)"` }],
    });
    expect(cmdFail.ran).toBe(true);
    expect(cmdFail.passed).toBe(false);
    expect(cmdFail.detail).toContain('cmd-fail');
  });

  it('automatically builds root dist/ and reloads fresh dist/observability/cost/usage-cost.js during acceptWorktree', async () => {
    const repo = makeTempDir();
    await runGit(repo, ['init', '-b', 'main']);
    await runGit(repo, ['config', 'user.name', 'Crucible Test']);
    await runGit(repo, ['config', 'user.email', 'test@crucible.local']);

    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.gitignore'), 'dist/\n.crucible-runtime/\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({
      name: 'accept-auto-root-build-fixture',
      type: 'module',
      scripts: {
        build: `node -e "const fs=require('fs');fs.mkdirSync('dist/observability/cost',{recursive:true});fs.copyFileSync('src/usage-cost.js','dist/observability/cost/usage-cost.js')"`,
      },
    }, null, 2));
    fs.writeFileSync(path.join(repo, 'src', 'usage-cost.js'), [
      "import * as fs from 'node:fs';",
      "import * as path from 'node:path';",
      'export function writeLedgerAndReport(root) {',
      "  fs.mkdirSync(path.join(root, '.crucible-runtime'), { recursive: true });",
      "  fs.writeFileSync(path.join(root, '.crucible-runtime', 'cost-report.md'), '# Cost Report v1\\n', 'utf8');",
      '}',
      '',
    ].join('\n'), 'utf8');
    recordUsageEntry(repo, {
      slug: 'auto-root-build-demo',
      feature: 'auto-root-build-demo',
      role: 'worker',
      provider: 'agy',
      model: 'gemini-pro-orchestrator-neon',
      billing: 'subscription',
      usage: { inputTokens: 100, cachedInputTokens: 0, outputTokens: 20 },
    });
    await runGit(repo, ['add', '.']);
    await runGit(repo, ['commit', '-m', 'init main with v1 usage-cost']);

    const wt = await startWorktree({ repoRoot: repo, slug: 'auto-root-build-demo', initSpec: true });
    fs.writeFileSync(path.join(wt.worktreePath, 'src', 'usage-cost.js'), [
      "import * as fs from 'node:fs';",
      "import * as path from 'node:path';",
      'export function writeLedgerAndReport(root) {',
      "  fs.mkdirSync(path.join(root, '.crucible-runtime'), { recursive: true });",
      "  fs.writeFileSync(path.join(root, '.crucible-runtime', 'cost-report.md'), '# Cost Report v2\\nGenerated by freshly compiled dist/observability/cost/usage-cost.js\\n', 'utf8');",
      '}',
      '',
    ].join('\n'), 'utf8');
    await runGit(wt.worktreePath, ['add', '.']);
    await runGit(wt.worktreePath, ['commit', '-m', 'upgrade usage-cost to v2']);

    expect(fs.existsSync(path.join(repo, 'dist', 'observability/cost/usage-cost.js'))).toBe(false);
    const accepted = await acceptWorktree({ repoRoot: repo, slug: 'auto-root-build-demo' });
    expect(accepted.rootBuildRan).toBe(true);
    expect(fs.existsSync(path.join(repo, 'dist', 'observability/cost/usage-cost.js'))).toBe(true);
    expect(fs.readFileSync(path.join(repo, 'dist', 'observability/cost/usage-cost.js'), 'utf8')).toContain('Cost Report v2');

    const runtimeReport = fs.readFileSync(path.join(repo, '.crucible-runtime', 'cost-report.md'), 'utf8');
    expect(runtimeReport).toContain('# Cost Report v2');
    expect(runtimeReport).toContain('Generated by freshly compiled dist/observability/cost/usage-cost.js');
    expect(fs.existsSync(path.join(repo, 'docs', 'cost-report.md'))).toBe(false);
    expect(await runGit(repo, ['ls-files', 'docs/cost-report.md', 'docs/usage.jsonl', 'overview.md'])).toBe('');
    expect(await runGit(repo, ['status', '--short'])).toBe('');
  });

  it('ignores legacy viewer config keys for backward compatibility and omits viewer from loaded config', () => {
    const dir = makeTempDir();
    const cfgPath = path.join(dir, 'crucible.config.json');

    // Absent config and {} preserve exact DEFAULT_CONFIG keys without viewer
    for (const raw of [null, {}]) {
      if (raw) fs.writeFileSync(cfgPath, JSON.stringify(raw));
      const cfg = loadConfig(dir, {});
      expect('viewer' in cfg).toBe(false);
      expect(Object.keys(cfg)).toEqual(Object.keys(DEFAULT_CONFIG));
    }

    // Legacy valid and malformed viewer shapes load cleanly without throwing and omit 'viewer'
    const legacyPayloads: unknown[] = [
      { viewer: { mainBranch: 'main', collections: [{ id: 'ev', kind: 'evidence', roots: ['docs/evidence'] }] } },
      { viewer: 'legacy-string' },
      { viewer: null },
      { viewer: { mainBranch: '../bad..ref', collections: [{ id: 'Bad_Id', kind: 'unknown', roots: ['../outside'] }] } },
    ];
    for (const payload of legacyPayloads) {
      fs.writeFileSync(cfgPath, JSON.stringify(payload));
      const loaded = loadConfig(dir, {});
      expect('viewer' in loaded).toBe(false);
      expect(Object.keys(loaded)).toEqual(Object.keys(DEFAULT_CONFIG));
    }
  });

  it('declares split verifyCommands in root crucible.config.json, adds scoped package scripts, and matches multi-build steps', async () => {
    const repoRoot = path.resolve(import.meta.dirname, '../../..');
    const rootCfg = loadConfig(repoRoot);
    expect(rootCfg.maxTaskNetLines).toBe(0);
    expect(rootCfg.verifyCommands).toEqual([
      {
        name: 'build',
        command: 'node ./node_modules/typescript/bin/tsc -p tsconfig.json',
        tier: 'fast',
        lockScope: 'worktree',
        parallelGroup: 'fast-checks',
        whenChanged: ['src/**', 'tsconfig.json', 'package.json', 'crucible.config.json'],
      },
      {
        name: 'build-vscode',
        command: 'node ./node_modules/typescript/bin/tsc -p vscode-extension/tsconfig.json',
        tier: 'fast',
        lockScope: 'worktree',
        parallelGroup: 'fast-checks',
        whenChanged: ['vscode-extension/**', 'scripts/package-vsix.mjs', 'package.json'],
      },
      {
        name: 'typecheck',
        command: 'node ./node_modules/typescript/bin/tsc -p tsconfig.test.json --noEmit',
        tier: 'fast',
        lockScope: 'worktree',
        parallelGroup: 'fast-checks',
        whenChanged: ['src/**', 'vscode-extension/**', 'tests/**', 'tsconfig.json', 'tsconfig.test.json', 'vscode-extension/tsconfig.json', 'package.json'],
      },
      {
        name: 'test:unit',
        command: 'node scripts/run-tests.mjs --layer unit',
        tier: 'fast',
        lockScope: 'worktree',
        parallelGroup: 'fast-checks',
      },
      {
        name: 'test:integration',
        command: 'node scripts/run-tests.mjs --layer integration',
        lockScope: 'worktree',
        tier: 'full',
      },
    ]);

    const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8')) as {
      scripts?: Record<string, string>;
    };
    expect(pkg.scripts).toMatchObject({
      build: 'tsc -p tsconfig.json && tsc -p vscode-extension/tsconfig.json',
      'build:core': 'tsc -p tsconfig.json',
      'build:vscode': 'tsc -p vscode-extension/tsconfig.json',
      typecheck: 'tsc -p tsconfig.test.json --noEmit && tsc -p vscode-extension/tsconfig.json --noEmit',
      test: 'vitest run',
      'test:unit': 'node scripts/run-tests.mjs --layer unit --full',
      'test:integration': 'node scripts/run-tests.mjs --layer integration',
      'test:integration:full': 'node scripts/run-tests.mjs --layer integration --full',
      'test:scoped': 'node scripts/run-tests.mjs',
      'test:profile': 'node scripts/run-tests.mjs --full --profile',
    });

    for (const [name, expected] of [
      ['build', true],
      [' Build ', true],
      ['build-core', true],
      ['build-vscode', true],
      ['BUILD:WEB', true],
      ['typecheck', false],
      ['test', false],
      ['rebuild', false],
    ] as const) {
      expect(isBuildVerifyCommandName(name)).toBe(expected);
    }

    const dir = makeTempDir();
    const recordCmd = (tag: string) => `node -e "require('fs').appendFileSync('ran.txt', '${tag}\\n')"`;
    const multiCfg = {
      evaluatorTimeoutMs: 10_000,
      verifyCommands: [
        { name: 'build', command: recordCmd('core'), whenChanged: ['src/**'] },
        { name: 'build-vscode', command: recordCmd('vscode'), whenChanged: ['vscode-extension/**'] },
        { name: 'Build:Web', command: recordCmd('web'), whenChanged: ['web/**'] },
        { name: 'typecheck', command: recordCmd('typecheck'), whenChanged: ['src/**'] },
        { name: 'rebuild', command: recordCmd('rebuild'), whenChanged: ['src/**'] },
      ],
    };
    const selective = await runWorkspaceBuild(dir, multiCfg, { changedFiles: ['vscode-extension\\src\\chat.ts', 'web/app.ts'] });
    expect(selective).toEqual({ ran: true, passed: true, detail: 'build passed' });
    expect(fs.readFileSync(path.join(dir, 'ran.txt'), 'utf8').trim().split(/\r?\n/)).toEqual(['vscode', 'web']);

    fs.rmSync(path.join(dir, 'ran.txt'), { force: true });
    const skippedAll = await runWorkspaceBuild(dir, multiCfg, { changedFiles: ['README.md'] });
    expect(skippedAll).toEqual({ ran: false, passed: true, detail: 'skipped (no matching changed files)' });
    expect(fs.existsSync(path.join(dir, 'ran.txt'))).toBe(false);
  });

  it('builds verify step env with overflow guard/stale-key cleanup and propagates it through verifyWorkspace', async () => {
    const staleBase: NodeJS.ProcessEnv = {
      KEEP_ME: 'yes',
      CRUCIBLE_VERIFY_TIER: 'stale',
      CRUCIBLE_VERIFY_BASE_REF: 'stale-ref',
      CRUCIBLE_CHANGED_FILES: '["stale.ts"]',
      CRUCIBLE_CHANGED_FILES_OVERFLOW: '1',
      CRUCIBLE_VERIFY_FULL_SCOPE: '1',
    };

    const scopedEnv = buildVerifyStepEnv({
      tier: 'fast',
      baseRef: ' main ',
      changedFiles: ['src\\a.ts', 'tests/a.test.ts'],
      fullScope: false,
    }, staleBase);
    expect(scopedEnv['KEEP_ME']).toBe('yes');
    expect(scopedEnv['CRUCIBLE_VERIFY_TIER']).toBe('fast');
    expect(scopedEnv['CRUCIBLE_VERIFY_BASE_REF']).toBe('main');
    expect(scopedEnv['CRUCIBLE_CHANGED_FILES']).toBe('["src/a.ts","tests/a.test.ts"]');
    expect(scopedEnv['CRUCIBLE_CHANGED_FILES_OVERFLOW']).toBeUndefined();
    expect(scopedEnv['CRUCIBLE_VERIFY_FULL_SCOPE']).toBeUndefined();

    const manyFiles = Array.from({ length: 400 }, (_, i) => `src/deep/module-${String(i).padStart(4, '0')}/component-implementation.ts`);
    const overflowEnv = buildVerifyStepEnv({ changedFiles: manyFiles, fullScope: true }, staleBase);
    expect(overflowEnv['CRUCIBLE_VERIFY_TIER']).toBe('full');
    expect(overflowEnv['CRUCIBLE_VERIFY_FULL_SCOPE']).toBe('1');
    expect(overflowEnv['CRUCIBLE_CHANGED_FILES']).toBeUndefined();
    expect(overflowEnv['CRUCIBLE_CHANGED_FILES_OVERFLOW']).toBe('1');
    expect(overflowEnv['CRUCIBLE_VERIFY_BASE_REF']).toBeUndefined();

    const dir = makeTempDir();
    const envCaptureCmd = `node -e "const fs=require('fs');const k=['CRUCIBLE_VERIFY_TIER','CRUCIBLE_VERIFY_BASE_REF','CRUCIBLE_CHANGED_FILES','CRUCIBLE_CHANGED_FILES_OVERFLOW','CRUCIBLE_VERIFY_FULL_SCOPE'];const out={};for(const x of k)if(process.env[x]!==undefined)out[x]=process.env[x];fs.writeFileSync('env.json',JSON.stringify(out));"`;
    const res = await verifyWorkspace(dir, {
      maxProductionLines: 0,
      evaluatorTimeoutMs: 10_000,
      verifyCommands: [{ name: 'test', command: envCaptureCmd, tier: 'full' }],
    }, {
      tier: 'full',
      baseRef: 'main',
      changedFiles: ['src\\x.ts'],
      fullScope: true,
      disableWriteGuard: true,
    });
    expect(res.passed).toBe(true);
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'env.json'), 'utf8'))).toEqual({
      CRUCIBLE_VERIFY_TIER: 'full',
      CRUCIBLE_VERIFY_BASE_REF: 'main',
      CRUCIBLE_CHANGED_FILES: '["src/x.ts"]',
      CRUCIBLE_VERIFY_FULL_SCOPE: '1',
    });
  });

  it('preserves both stderr and stdout in formatStepFailureDetail, handles surrogate boundaries, and prioritizes specific Vitest failure lines', async () => {
    expect(formatStepFailureDetail('', '   \n  ')).toBe('');
    expect(formatStepFailureDetail('err', 'out', 0)).toBe('');

    const longOut = `OUT_HEAD ${'✓ tests/pass.test.ts\n'.repeat(200)}OUT_TAIL`;
    const shortErr = 'FAIL tests/target.test.ts > breaks\nAssertionError: expected 1 to be 2';
    const d1 = formatStepFailureDetail(shortErr, longOut, 600);
    expect(d1.length).toBeLessThanOrEqual(600);
    expect(d1.indexOf('[stderr]')).toBe(0);
    expect(d1).toContain(shortErr);
    expect(d1.indexOf('[stdout]')).toBeGreaterThan(d1.indexOf(shortErr));
    expect(d1).toContain('OUT_HEAD');
    expect(d1).toContain('…(truncated)…');
    expect(d1).toContain('OUT_TAIL');

    const longErr = `ERR_HEAD ${'x'.repeat(3000)} ERR_TAIL`;
    const shortOut = 'OK_OUT';
    const d2 = formatStepFailureDetail(longErr, shortOut, 500);
    expect(d2.length).toBeLessThanOrEqual(500);
    expect(d2).toContain('ERR_HEAD');
    expect(d2).toContain('ERR_TAIL');
    expect(d2).toContain('OK_OUT');
    // Unused stdout budget redistributed to stderr gives stderr well over 60% of 481 chars (~288)
    expect(d2.indexOf('\n[stdout]\n') - '[stderr]\n'.length).toBeGreaterThan(450);

    for (const maxChars of [15, 25, 61, 62, 100]) {
      const s = formatStepFailureDetail(`E${'🚀'.repeat(40)}`, `O${'🧪'.repeat(40)}`, maxChars);
      expect(s.length).toBeLessThanOrEqual(maxChars);
      expect(Buffer.from(s, 'utf8').toString('utf8')).toBe(s);
    }

    const dir = makeTempDir();
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'a.ts'), 'export const A = 1;\n');
    const stepFail = await verifyWorkspace(dir, {
      maxProductionLines: 0,
      evaluatorTimeoutMs: 10_000,
      verifyCommands: [{
        name: 'test',
        command: `node -e "console.log('STDOUT_HEAD ' + 'p'.repeat(3000) + ' STDOUT_TAIL'); console.error('STDERR_BOOM'); process.exit(1)"`,
      }],
    });
    expect(stepFail.passed).toBe(false);
    const detail = stepFail.steps[0]?.detail ?? '';
    expect(detail).toContain('STDERR_BOOM');
    expect(detail).toContain('STDOUT_HEAD');
    expect(detail).toContain('STDOUT_TAIL');
    expect(detail.indexOf('[stderr]')).toBeLessThan(detail.indexOf('[stdout]'));

    const combinedVitest = [
      '[stderr]',
      'FAIL tests/foo.test.ts > fails cleanly',
      'AssertionError: expected true to be false',
      '…(truncated)…',
      '[stdout]',
      'Test Files 1 failed | 10 passed (11)',
      'Tests 2 failed | 461 passed (463)',
    ].join('\n');
    expect(summarizeFailureLine(combinedVitest, 80)).toBe('AssertionError: expected true to be false');
    expect(summarizeFailureLine('[stderr]\n…(truncated)…\n[stdout]\nTests 2 failed | 461 passed (463)', 80)).toBe('Tests 2 failed | 461 passed (463)');
    expect(summarizeFailureLine('[stderr]\n[stdout]\n…(truncated)…')).toBe('');
  });

  it('strips secret env vars and redirects HOME/USERPROFILE/TEMP in buildSanitizedBlackboxEnv and executeBlackboxTestFile', async () => {
    const reportDir = makeTempDir();
    const sanitized = buildSanitizedBlackboxEnv(reportDir, {
      Path: 'C:\\Windows\\System32',
      ComSpec: 'C:\\Windows\\System32\\cmd.exe',
      LANG: 'en_US.UTF-8',
      LC_ALL: 'C.UTF-8',
      NODE_ENV: 'test',
      HOME: 'C:\\Users\\real-user',
      USERPROFILE: 'C:\\Users\\real-user',
      TEMP: 'C:\\Users\\real-user\\AppData\\Local\\Temp',
      TMP: 'C:\\Users\\real-user\\AppData\\Local\\Temp',
      OPENAI_API_KEY: 'sk-openai-secret',
      ANTHROPIC_API_KEY: 'sk-ant-secret',
      GEMINI_API_KEY: 'gem-secret',
      GITHUB_TOKEN: 'ghp-secret',
      AWS_SECRET_ACCESS_KEY: 'aws-secret',
    });

    expect(sanitized['Path']).toBe('C:\\Windows\\System32');
    expect(sanitized['ComSpec']).toBe('C:\\Windows\\System32\\cmd.exe');
    expect(sanitized['LANG']).toBe('en_US.UTF-8');
    expect(sanitized['LC_ALL']).toBe('C.UTF-8');
    expect(sanitized['NODE_ENV']).toBe('test');
    expect(sanitized['HOME']).toBe(reportDir);
    expect(sanitized['USERPROFILE']).toBe(reportDir);
    expect(sanitized['TEMP']).toBe(reportDir);
    expect(sanitized['TMP']).toBe(reportDir);
    expect(sanitized['TMPDIR']).toBe(reportDir);
    for (const secretKey of ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'GEMINI_API_KEY', 'GITHUB_TOKEN', 'AWS_SECRET_ACCESS_KEY']) {
      expect(sanitized[secretKey]).toBeUndefined();
    }

    const worktree = makeTempDir();
    fs.mkdirSync(path.join(worktree, 'tests'), { recursive: true });
    fs.writeFileSync(path.join(worktree, 'package.json'), JSON.stringify({ name: 'bb-env-probe', type: 'module' }));
    fs.symlinkSync(
      path.resolve(import.meta.dirname, '../../..', 'node_modules'),
      path.join(worktree, 'node_modules'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );

    const secrets: Record<string, string> = {
      OPENAI_API_KEY: 'probe-openai',
      ANTHROPIC_API_KEY: 'probe-anthropic',
      GEMINI_API_KEY: 'probe-gemini',
      GITHUB_TOKEN: 'probe-gh',
      AWS_SECRET_ACCESS_KEY: 'probe-aws',
    };
    const prevEnv: Record<string, string | undefined> = {};
    for (const [k, v] of Object.entries(secrets)) {
      prevEnv[k] = process.env[k];
      process.env[k] = v;
    }

    try {
      const outcome = await executeBlackboxTestFile({
        worktreePath: worktree,
        evaluatorId: 'env-probe',
        timeoutMs: 20_000,
        testFileContent: [
          'import { expect, it } from "vitest";',
          'it("isolates env and temp dirs", () => {',
          '  for (const k of ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "GEMINI_API_KEY", "GITHUB_TOKEN", "AWS_SECRET_ACCESS_KEY"]) {',
          '    expect(process.env[k]).toBeUndefined();',
          '  }',
          '  expect(process.env.HOME).toContain("crucible-vitest-");',
          '  expect(process.env.USERPROFILE).toBe(process.env.HOME);',
          '  expect(process.env.TEMP).toBe(process.env.HOME);',
          '  expect(process.env.TMP).toBe(process.env.HOME);',
          '});',
        ].join('\n'),
      });
      expect(outcome).toMatchObject({ compiled: true, executed: true, passedTests: 1, failedTests: 0, failureSummary: null });
    } finally {
      for (const [k, prev] of Object.entries(prevEnv)) {
        if (prev === undefined) delete process.env[k];
        else process.env[k] = prev;
      }
    }
  });

  it('parses/validates verifyCommands[].lockGroup and batches/skips withStepLock lazily in verifyWorkspace', async () => {
    const dir = makeTempDir();
    const cfgPath = path.join(dir, 'crucible.config.json');

    fs.writeFileSync(cfgPath, JSON.stringify({
      verifyCommands: [
        { name: 'omitted', command: 'echo 1' },
        { name: 'def', command: 'echo 2', lockGroup: 'default' },
        { name: 'none-step', command: 'echo 3', lockGroup: 'none' },
        { name: 'cs-build', command: 'echo 4', lockGroup: 'dotnet' },
      ],
    }));
    const loaded = loadConfig(dir);
    expect(loaded.verifyCommands).toEqual([
      { name: 'omitted', command: 'echo 1' },
      { name: 'def', command: 'echo 2', lockGroup: 'default' },
      { name: 'none-step', command: 'echo 3', lockGroup: 'none' },
      { name: 'cs-build', command: 'echo 4', lockGroup: 'dotnet' },
    ]);
    expect('lockGroup' in loaded.verifyCommands![0]!).toBe(false);

    for (const badGroup of ['../bad', 'UPPER', '', '   ', 'has space', 'a\0b', 123, null]) {
      fs.writeFileSync(cfgPath, JSON.stringify({
        verifyCommands: [{ name: 'step', command: 'echo ok', lockGroup: badGroup }],
      }));
      expect(() => loadConfig(dir)).toThrow();
    }

    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'a.ts'), 'export const A = 1;\nexport const B = 2;\n');

    const trackLock = () => {
      const calls: string[] = [];
      const active = new Set<string>();
      const withStepLock = async <T>(group: string, fn: () => Promise<T>): Promise<T> => {
        expect(active.size).toBe(0);
        calls.push(group);
        active.add(group);
        try { return await fn(); } finally { active.delete(group); }
      };
      return { calls, active, withStepLock };
    };

    // 1. Pre-check failure (loc-cap), all-skipped (tier/whenChanged), and lockGroup: 'none' never acquire locks
    const okCmd = `node -e "process.exit(0)"`;
    for (const scenario of [
      {
        maxProductionLines: 1,
        options: {},
        verifyCommands: [{ name: 'dotnet-step', command: okCmd, lockGroup: 'dotnet' }],
        expectedPassed: false,
      },
      {
        maxProductionLines: 0,
        options: { tier: 'fast' as const, changedFiles: ['README.md'] },
        verifyCommands: [
          { name: 'full-step', command: okCmd, tier: 'full' as const, lockGroup: 'dotnet' },
          { name: 'cs-step', command: okCmd, whenChanged: ['**/*.cs'], lockGroup: 'dotnet' },
          { name: 'none-step', command: okCmd, lockGroup: 'none' },
        ],
        expectedPassed: true,
      },
    ]) {
      const tracker = trackLock();
      const res = await verifyWorkspace(dir, {
        maxProductionLines: scenario.maxProductionLines,
        evaluatorTimeoutMs: 10_000,
        verifyCommands: scenario.verifyCommands,
      }, { ...scenario.options, withStepLock: tracker.withStepLock });
      expect(res.passed).toBe(scenario.expectedPassed);
      expect(tracker.calls).toEqual([]);
    }

    // 2. Contiguous same-group commands batch into one lock call; 'none' and skipped steps break or bypass cleanly
    const batchTracker = trackLock();
    const batchRes = await verifyWorkspace(dir, {
      maxProductionLines: 0,
      evaluatorTimeoutMs: 10_000,
      verifyCommands: [
        { name: 'dn-1', command: okCmd, lockGroup: 'dotnet' },
        { name: 'skip-mid', command: okCmd, whenChanged: ['**/*.cs'], lockGroup: 'dotnet' },
        { name: 'dn-2', command: okCmd, lockGroup: 'dotnet' },
        { name: 'free', command: okCmd, lockGroup: 'none' },
        { name: 'bl-1', command: okCmd, lockGroup: 'blender' },
        { name: 'bl-2', command: okCmd, lockGroup: 'blender' },
        { name: 'def-1', command: okCmd },
        { name: 'def-2', command: okCmd, lockGroup: 'default' },
      ],
    }, { changedFiles: ['src/a.ts'], withStepLock: batchTracker.withStepLock });
    expect(batchRes.passed).toBe(true);
    expect(batchTracker.calls).toEqual(['dotnet', 'dotnet', 'blender', 'default']);

    // 3. Failure inside a batch stops remaining commands and releases lock via finally
    const failTracker = trackLock();
    const failRes = await verifyWorkspace(dir, {
      maxProductionLines: 0,
      evaluatorTimeoutMs: 10_000,
      verifyCommands: [
        { name: 'dn-fail', command: `node -e "process.exit(1)"`, lockGroup: 'dotnet' },
        { name: 'dn-after', command: okCmd, lockGroup: 'dotnet' },
        { name: 'bl-after', command: okCmd, lockGroup: 'blender' },
      ],
    }, { withStepLock: failTracker.withStepLock });
    expect(failRes.passed).toBe(false);
    expect(failRes.steps.map((s) => s.step)).toEqual(['dn-fail']);
    expect(failTracker.calls).toEqual(['dotnet']);
    expect(failTracker.active.size).toBe(0);

    // 4. package.json fallback: empty scripts skips lock; >=1 runnable script acquires 'default' once
    const emptyPkgDir = makeTempDir();
    fs.writeFileSync(path.join(emptyPkgDir, 'package.json'), JSON.stringify({ name: 'empty', scripts: { lint: okCmd } }));
    const emptyTracker = trackLock();
    const emptyRes = await verifyWorkspace(emptyPkgDir, { maxProductionLines: 0, evaluatorTimeoutMs: 10_000 }, { withStepLock: emptyTracker.withStepLock });
    expect(emptyRes.passed).toBe(true);
    expect(emptyTracker.calls).toEqual([]);

    const fbDir = makeTempDir();
    fs.writeFileSync(path.join(fbDir, 'package.json'), JSON.stringify({ name: 'fb', scripts: { build: okCmd, test: okCmd } }));
    const fbTracker = trackLock();
    const fbRes = await verifyWorkspace(fbDir, { maxProductionLines: 0, evaluatorTimeoutMs: 10_000 }, { withStepLock: fbTracker.withStepLock });
    expect(fbRes.passed).toBe(true);
    expect(fbRes.steps.map((s) => s.step)).toEqual(['build', 'test']);
    expect(fbTracker.calls).toEqual(['default']);
  });

  it('evaluates trivial node process.exit commands in-process across verifyWorkspace and runWorkspaceBuild', async () => {
    const cases: Array<[string, { exitCode: number } | null]> = [
      ['node -e "process.exit(0)"', { exitCode: 0 }],
      ["node --eval 'process.exit(1);'", { exitCode: 1 }],
      ['  node   -e   "  process.exit( 255 ) ; "  ', { exitCode: 255 }],
      ['node --eval "process.exit(42)"', { exitCode: 42 }],
      ['node -e "console.log(1); process.exit(0)"', null],
      ['node -e "process.exit(0); console.log(1)"', null],
      ['node -e "process.exit(0)" && echo hi', null],
      ['node -e "process.exit(0)"; echo hi', null],
      ['node -e "process.exit(0)" | cat', null],
      ['node -e "process.exit(0)" > out.txt', null],
      ['node -e "process.exit(256)"', null],
      ['node -e "process.exit(-1)"', null],
      ['node -e "process.exit(0)\'', null],
      ['node -e process.exit(0)', null],
      ['npm test', null],
      ['node script.js', null],
      [`node -e "require('fs').writeFileSync('x', '1')"`, null],
    ];
    for (const [cmd, expected] of cases) {
      expect(tryEvaluateTrivialNodeExitCommand(cmd), cmd).toEqual(expected);
    }

    const dir = makeTempDir();
    const passRes = await verifyWorkspace(dir, {
      maxProductionLines: 0,
      evaluatorTimeoutMs: 10_000,
      verifyCommands: [
        { name: 'ok-1', command: 'node -e "process.exit(0)"' },
        { name: 'ok-2', command: "node --eval 'process.exit(0);'" },
      ],
    });
    expect(passRes.passed).toBe(true);
    expect(passRes.steps).toEqual([
      { step: 'ok-1', passed: true, durationMs: 0, detail: 'ok-1 passed' },
      { step: 'ok-2', passed: true, durationMs: 0, detail: 'ok-2 passed' },
    ]);

    const failRes = await verifyWorkspace(dir, {
      maxProductionLines: 0,
      evaluatorTimeoutMs: 10_000,
      verifyCommands: [
        { name: 'bad', command: 'node -e "process.exit(3)"' },
        { name: 'after', command: 'node -e "process.exit(0)"' },
      ],
    });
    expect(failRes.passed).toBe(false);
    expect(failRes.steps).toEqual([
      { step: 'bad', passed: false, durationMs: 0, detail: 'bad failed (3)' },
    ]);

    const lockCalls: string[] = [];
    const withStepLock = async <T>(group: string, fn: () => Promise<T>): Promise<T> => {
      lockCalls.push(group);
      return fn();
    };
    const buildPass = await runWorkspaceBuild(dir, {
      evaluatorTimeoutMs: 10_000,
      verifyCommands: [{ name: 'build', command: 'node -e "process.exit(0)"', lockGroup: 'core' }],
    }, { withStepLock });
    expect(buildPass).toEqual({ ran: true, passed: true, detail: 'build passed' });
    const buildFail = await runWorkspaceBuild(dir, {
      evaluatorTimeoutMs: 10_000,
      verifyCommands: [{ name: 'build-ui', command: "node --eval 'process.exit(7);'", lockGroup: 'ui' }],
    }, { withStepLock });
    expect(buildFail).toEqual({ ran: true, passed: false, detail: 'build-ui failed (7)' });
    expect(lockCalls).toEqual(['core', 'ui']);
  });

  it('parses, validates, and resolves forge config with backward-compatible defaults and root repo config', () => {
    const bare = parseConfig({});
    expect('forge' in bare).toBe(false);
    const defaultScout = { enabled: false, timeoutMs: 180_000, maxContextPackTokens: 12_000 };
    expect(resolveForgeConfig(bare)).toEqual({
      defaultReview: false,
      verifyTier: 'full',
      maxReviewFixes: 1,
      reviewEvaluators: undefined,
      scout: defaultScout,
    });
    expect(resolveForgeConfig({ run: {} })).toEqual({
      defaultReview: false,
      verifyTier: 'full',
      maxReviewFixes: 1,
      reviewEvaluators: undefined,
      scout: defaultScout,
    });

    const validCases = [
      {
        raw: { defaultReview: true },
        expectedParsed: { defaultReview: true },
        expectedResolved: { defaultReview: true, verifyTier: 'full', maxReviewFixes: 1, reviewEvaluators: undefined, scout: defaultScout },
      },
      {
        raw: { verifyTier: 'fast', maxReviewFixes: 0 },
        expectedParsed: { verifyTier: 'fast', maxReviewFixes: 0 },
        expectedResolved: { defaultReview: false, verifyTier: 'fast', maxReviewFixes: 0, reviewEvaluators: undefined, scout: defaultScout },
      },
      {
        raw: { defaultReview: true, verifyTier: 'full', maxReviewFixes: 5, reviewEvaluators: ['antigravity', 'claude'] },
        expectedParsed: { defaultReview: true, verifyTier: 'full', maxReviewFixes: 5, reviewEvaluators: ['antigravity', 'claude'] },
        expectedResolved: { defaultReview: true, verifyTier: 'full', maxReviewFixes: 5, reviewEvaluators: ['antigravity', 'claude'], scout: defaultScout },
      },
    ];
    for (const tc of validCases) {
      const parsed = parseConfig({ run: tc.raw });
      expect(parsed.run).toEqual(tc.expectedParsed);
      expect(Object.keys(parsed.run!)).toEqual(Object.keys(tc.expectedParsed));
      const resolved = resolveForgeConfig(parsed);
      expect(resolved).toEqual(tc.expectedResolved);
      if (resolved.reviewEvaluators && parsed.run?.reviewEvaluators) {
        expect(resolved.reviewEvaluators).not.toBe(parsed.run.reviewEvaluators);
      }
    }

    const customEvalCfg = parseConfig({
      evaluators: [{ id: 'custom-ev', provider: 'agy', model: 'm1', effort: 'high' }],
      run: { defaultReview: true, reviewEvaluators: ['custom-ev'] },
    });
    expect(customEvalCfg.run).toEqual({ defaultReview: true, reviewEvaluators: ['custom-ev'] });

    const invalidCases: Array<[unknown, RegExp]> = [
      [null, /run must be an object/],
      ['fast', /run must be an object/],
      [true, /run must be an object/],
      [[], /run must be an object/],
      [123, /run must be an object/],
      [{ defaultReview: 'true' }, /run\.defaultReview must be a boolean/],
      [{ verifyTier: 'slow' }, /run\.verifyTier must be fast or full/],
      [{ verifyTier: '' }, /run\.verifyTier must be fast or full/],
      [{ verifyTier: 123 }, /run\.verifyTier must be fast or full/],
      [{ maxReviewFixes: -1 }, /run\.maxReviewFixes/],
      [{ maxReviewFixes: 6 }, /run\.maxReviewFixes/],
      [{ maxReviewFixes: 1.5 }, /run\.maxReviewFixes/],
      [{ maxReviewFixes: '1' }, /run\.maxReviewFixes/],
      [{ reviewEvaluators: 'antigravity' }, /run\.reviewEvaluators must be an array/],
      [{ reviewEvaluators: [] }, /run\.reviewEvaluators must be a non-empty string array/],
      [{ reviewEvaluators: [''] }, /run\.reviewEvaluators\[0\]/],
      [{ reviewEvaluators: ['   '] }, /run\.reviewEvaluators\[0\]/],
      [{ reviewEvaluators: [123] }, /run\.reviewEvaluators\[0\]/],
      [{ reviewEvaluators: ['antigravity', 'unknown-eval'] }, /unknown evaluator id\(s\): unknown-eval/],
    ];
    for (const [badForge, pattern] of invalidCases) {
      expect(() => parseConfig({ run: badForge }), JSON.stringify(badForge)).toThrow(pattern);
    }

    const repoRoot = path.resolve(import.meta.dirname, '../../..');
    const rootCfg = loadConfig(repoRoot);
    expect(rootCfg.maxBundleBytes).toBe(180_000);
    expect(rootCfg.reviewConsensus?.enabled).toBe(false);
    expect(rootCfg.run).toEqual({
      defaultReview: true,
      verifyTier: 'fast',
      maxReviewFixes: 1,
      scout: { enabled: true, adaptive: true, timeoutMs: 180_000, maxContextPackTokens: 12_000 },
    });
    expect(resolveForgeConfig(rootCfg)).toEqual({
      defaultReview: true,
      verifyTier: 'fast',
      maxReviewFixes: 1,
      reviewEvaluators: undefined,
      scout: { enabled: true, adaptive: true, timeoutMs: 180_000, maxContextPackTokens: 12_000 },
    });
    expect(getDefaultEvaluators(rootCfg.evaluators).map((e) => e.id)).toEqual(['antigravity']);
    expect(getDefaultEvaluators(DEFAULT_CONFIG.evaluators).map((e) => e.id)).toEqual(['antigravity']);
  });

  it('fails closed on removed legacy configuration keys with migration hints', () => {
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ forge: { defaultReview: true } }, 'run'],
      [{ surgeon: { provider: 'agy', model: 'm', effort: 'high' } }, 'worker'],
      [{ debtScan: { mode: 'off' } }, 'healthScan'],
      [{ blindConsensus: { enabled: false } }, 'reviewConsensus'],
      [{ ontology: { dir: 'docs/ontology' } }, 'rules'],
      [{ autoAccept: { enabled: false } }, 'autoMerge'],
      [{ models: { triage: { provider: 'agy', model: 'm', effort: 'high' } } }, 'models.quick'],
      [{ models: { consultation: { provider: 'agy', model: 'm', effort: 'high' } } }, 'models.chat'],
      [{ e2e: { enabled: true, command: 'echo ok', rubric: {} } }, 'e2e.criteria'],
    ];
    for (const [override, expectedNewKey] of cases) {
      expect(() => parseConfig(override), expectedNewKey).toThrow(new RegExp(`no longer supported.*${expectedNewKey.replace('.', '\\.')}`));
    }
  });

  it('skips package.json test script in verifyWorkspace fallback when tier=fast and runs all scripts when tier=full', async () => {
    const dir = makeTempDir();
    const okCmd = 'node -e "process.exit(0)"';
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
      name: 'fb-tier',
      scripts: { build: okCmd, typecheck: okCmd, test: okCmd },
    }));
    const fastRes = await verifyWorkspace(dir, { maxProductionLines: 0, evaluatorTimeoutMs: 10_000 }, { tier: 'fast' });
    expect(fastRes.passed).toBe(true);
    expect(fastRes.steps.find((s) => s.step === 'test')).toEqual({
      step: 'test',
      passed: true,
      durationMs: 0,
      detail: 'skipped (tier=fast fallback)',
      skipped: true,
    });
    expect(fastRes.steps.filter((s) => !s.skipped).map((s) => s.step)).toEqual(['build', 'typecheck']);

    const fullRes = await verifyWorkspace(dir, { maxProductionLines: 0, evaluatorTimeoutMs: 10_000 }, { tier: 'full' });
    expect(fullRes.passed).toBe(true);
    expect(fullRes.steps.map((s) => s.step)).toEqual(['build', 'typecheck', 'test']);
    expect(fullRes.steps.every((s) => !s.skipped)).toBe(true);
  });

  it('disables wall-clock timeouts for verifyWorkspace test steps and executeBlackboxTestFile while keeping non-test step timeouts', async () => {
    for (const [name, expected] of [
      ['test', true],
      [' TEST ', true],
      ['test:unit', true],
      ['test-e2e', true],
      ['TEST:SCOPED', true],
      ['build', false],
      ['typecheck', false],
      ['testing', false],
      ['test_foo', false],
      ['contest', false],
    ] as const) {
      expect(isTestVerifyCommandName(name), name).toBe(expected);
    }

    const dir = makeTempDir();
    const slowPassCmd = 'node -e "setTimeout(() => process.exit(0), 60)"';
    const cmdRes = await verifyWorkspace(dir, {
      maxProductionLines: 0,
      evaluatorTimeoutMs: 1,
      verifyCommands: [
        { name: 'test', command: slowPassCmd },
        { name: 'test:unit', command: slowPassCmd },
        { name: 'TEST-e2e', command: slowPassCmd },
      ],
    });
    expect(cmdRes.passed).toBe(true);
    expect(cmdRes.steps.map((s) => s.step)).toEqual(['test', 'test:unit', 'TEST-e2e']);

    const fbDir = makeTempDir();
    fs.writeFileSync(path.join(fbDir, 'package.json'), JSON.stringify({
      name: 'fb-test-no-timeout',
      scripts: { test: slowPassCmd },
    }));
    const fbRes = await verifyWorkspace(fbDir, { maxProductionLines: 0, evaluatorTimeoutMs: 1 });
    expect(fbRes.passed).toBe(true);
    expect(fbRes.steps.map((s) => s.step)).toEqual(['test']);

    await expect(
      verifyWorkspace(dir, {
        maxProductionLines: 0,
        evaluatorTimeoutMs: 50,
        verifyCommands: [{ name: 'typecheck', command: 'node -e "setTimeout(() => {}, 500)"' }],
      }),
    ).rejects.toThrow(/timed out after 50ms/i);

    const worktree = makeTempDir();
    fs.mkdirSync(path.join(worktree, 'tests'), { recursive: true });
    fs.writeFileSync(path.join(worktree, 'package.json'), JSON.stringify({ name: 'bb-no-timeout', type: 'module' }));
    fs.symlinkSync(
      path.resolve(import.meta.dirname, '../../..', 'node_modules'),
      path.join(worktree, 'node_modules'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    const bbTest = 'import { expect, it } from "vitest";\nit("passes without timeout", async () => { await new Promise((r) => setTimeout(r, 30)); expect(1).toBe(1); });\n';
    const withTinyTimeout = await executeBlackboxTestFile({
      worktreePath: worktree,
      evaluatorId: 'tiny-timeout',
      timeoutMs: 1,
      testFileContent: bbTest,
    });
    expect(withTinyTimeout).toMatchObject({ compiled: true, executed: true, passedTests: 1, failedTests: 0, failureSummary: null });

    const withOmittedTimeout = await executeBlackboxTestFile({
      worktreePath: worktree,
      evaluatorId: 'omitted-timeout',
      testFileContent: bbTest,
    });
    expect(withOmittedTimeout).toMatchObject({ compiled: true, executed: true, passedTests: 1, failedTests: 0, failureSummary: null });
  });

  it('accepts maxBundleBytes: 0 while keeping DEFAULT_CONFIG.maxBundleBytes at 180_000 and rejecting negative or non-integer values', () => {
    expect(DEFAULT_CONFIG.maxBundleBytes).toBe(180_000);
    expect(parseConfig({}).maxBundleBytes).toBe(180_000);
    expect(parseConfig({ maxBundleBytes: 0 }).maxBundleBytes).toBe(0);
    expect(parseConfig({ maxBundleBytes: 12_000 }).maxBundleBytes).toBe(12_000);
    for (const bad of [-1, 1.5, '100']) {
      expect(() => parseConfig({ maxBundleBytes: bad }), String(bad)).toThrow(/maxBundleBytes/);
    }
  });

  it('enforces 3-judgment separation and 3-run failure retention in verify-judgment helpers', () => {
    expect(hasFastTierSkippedStep([{ step: 'test', passed: true, durationMs: 0, detail: 'skipped (tier=full)', skipped: true }])).toBe(true);
    expect(hasFastTierSkippedStep([{ step: 'test', passed: true, durationMs: 0, detail: 'skipped (tier=fast fallback)', skipped: true }])).toBe(true);
    expect(hasFastTierSkippedStep([{ step: 'cs', passed: true, durationMs: 0, detail: 'skipped (no matching changed files)', skipped: true }])).toBe(false);

    const binding = { baseSha: 'base1', candidateSha: 'head1', contractHash: 'c1', verifyConfigHash: 'v1', surfaceHash: 's1' };
    const mkReceipt = (ov: Partial<typeof binding> = {}) => ({
      schemaVersion: 'crucible-receipt-v1' as const,
      ...binding,
      ...ov,
      governanceApplied: true,
      writeGuardMode: 'scoped-strict' as const,
      writeGuardEnabled: true,
      e2eStatus: 'not-required' as const,
      semanticContractStatus: 'not-required' as const,
      verifiedAt: '2026-12-23T00:00:00Z',
    });
    const mkVr = (steps: Array<{ step: string; passed: boolean; detail: string; skipped?: boolean }>, passed: boolean, receipt = mkReceipt()) => ({
      targetDir: '/wt',
      passed,
      productionFiles: 1,
      productionLines: 1,
      maxProductionLines: 0,
      steps: steps.map((s) => ({ ...s, durationMs: 0 })),
      gateReceipt: receipt,
    });
    const mkPrev = (phase: 'VERIFY_FAILED' | 'STARTED' | 'VERIFIED_READY', verifyPassed: boolean | null, vr: ReturnType<typeof mkVr> | undefined, headSha = 'head1', attempts = 1) => ({
      phase,
      headSha,
      verifyPassed,
      verifyAttempts: attempts,
      note: 'prev',
      ...(vr ? { verification: vr } : {}),
    });

    // Receipt absent on same headSha fails closed
    expect(isSameVerifyTargetState(mkPrev('VERIFY_FAILED', false, undefined), 'head1', binding)).toBe(true);
    expect(isSameVerifyTargetState(mkPrev('VERIFY_FAILED', false, mkVr([], false, mkReceipt({ surfaceHash: 's2' }))), 'head1', binding)).toBe(false);
    expect(isSameVerifyTargetState(mkPrev('VERIFY_FAILED', false, mkVr([], false)), 'head2', binding)).toBe(false);

    const testFail = mkPrev('VERIFY_FAILED', false, mkVr([{ step: 'test', passed: false, detail: 'boom' }], false));
    const buildFail = mkPrev('VERIFY_FAILED', false, mkVr([{ step: 'build', passed: false, detail: 'tsc err' }], false));
    const opaqueFail = mkPrev('VERIFY_FAILED', false, undefined);
    const syntheticFail = mkPrev('VERIFY_FAILED', false, mkVr([{ step: 'blind-fix-invalidated', passed: false, detail: 'moved' }], false));

    // Release rules
    expect(canReleaseUnresolvedVerifyFailure({ prev: testFail, currentSteps: [{ step: 'build', passed: true, durationMs: 0, detail: 'ok' }, { step: 'test', passed: true, durationMs: 0, detail: 'skipped (tier=full)', skipped: true }], skippedFull: true, noWriteGuard: false })).toBe(false);
    expect(canReleaseUnresolvedVerifyFailure({ prev: buildFail, currentSteps: [{ step: 'build', passed: true, durationMs: 0, detail: 'ok' }, { step: 'test', passed: true, durationMs: 0, detail: 'skipped (tier=full)', skipped: true }], skippedFull: true, noWriteGuard: false })).toBe(true);
    expect(canReleaseUnresolvedVerifyFailure({ prev: opaqueFail, currentSteps: [{ step: 'build', passed: true, durationMs: 0, detail: 'ok' }], skippedFull: true, noWriteGuard: false })).toBe(false);
    expect(canReleaseUnresolvedVerifyFailure({ prev: syntheticFail, currentSteps: [{ step: 'blind-fix-invalidated', passed: true, durationMs: 0, detail: 'fake' }], skippedFull: true, noWriteGuard: false })).toBe(false);
    expect(canReleaseUnresolvedVerifyFailure({ prev: syntheticFail, currentSteps: [{ step: 'build', passed: true, durationMs: 0, detail: 'ok' }], skippedFull: false, noWriteGuard: false })).toBe(true);

    const common = {
      headSha: 'head1',
      expectedBinding: binding,
      rawPassed: true,
      dirtyCount: 0,
      e2eStatus: 'not-required' as const,
      semanticContractStatus: 'not-required' as const,
      locNote: '1 LOC',
      summarizeFailureLine,
    };

    for (const step of ['prior-unresolved-failure', 'blind-fix-invalidated']) {
      const prev = mkPrev('VERIFY_FAILED', false, mkVr([{ step, passed: false, detail: 'invalidated' }], false));
      const currentResult = mkVr([
        { step: 'build', passed: true, detail: 'ok' },
        { step: 'heavy', passed: true, detail: 'skipped (no matching changed files)', skipped: true },
      ], true);
      const fast = resolveVerifyWorktreeJudgment({ ...common, prev, currentResult, tier: 'fast', noWriteGuard: false });
      expect(fast).toMatchObject({ phase: 'VERIFY_FAILED', verifyPassed: false, verifiedSha: null,
        retainedPriorFailure: true, shouldWriteVerifyEvidence: false, verification: prev.verification });
      const full = resolveVerifyWorktreeJudgment({ ...common, prev, currentResult, tier: 'full', noWriteGuard: false });
      expect(full.phase).toBe('VERIFIED_READY');
    }

    // 3-run sequence: full FAIL(test) -> fast FAIL(build) (retains test!) -> fast PASS(build) (STILL VERIFY_FAILED!) -> full PASS
    const run2 = resolveVerifyWorktreeJudgment({
      ...common,
      prev: testFail,
      currentResult: mkVr([
        { step: 'build', passed: false, detail: 'tsc' },
        { step: 'test', passed: true, detail: 'skipped (tier=full)', skipped: true },
      ], false),
      rawPassed: false,
      tier: 'fast',
      noWriteGuard: false,
    });
    expect(run2.phase).toBe('VERIFY_FAILED');
    expect(run2.verification.steps.some((s) => s.step === 'test' && !s.passed)).toBe(true);

    const run3 = resolveVerifyWorktreeJudgment({
      ...common,
      prev: mkPrev(run2.phase, run2.verifyPassed, run2.verification as ReturnType<typeof mkVr>, 'head1', run2.verifyAttempts),
      currentResult: mkVr([
        { step: 'build', passed: true, detail: 'ok' },
        { step: 'test', passed: true, detail: 'skipped (tier=full)', skipped: true },
      ], true),
      tier: 'fast',
      noWriteGuard: false,
    });
    expect(run3.phase).toBe('VERIFY_FAILED');
    expect(run3.verifyPassed).toBe(false);
    expect(run3.shouldWriteVerifyEvidence).toBe(false);
    expect(run3.retainedPriorFailure).toBe(true);

    const run4 = resolveVerifyWorktreeJudgment({
      ...common,
      prev: mkPrev(run3.phase, run3.verifyPassed, run3.verification as ReturnType<typeof mkVr>, 'head1', run3.verifyAttempts),
      currentResult: mkVr([
        { step: 'build', passed: true, detail: 'ok' },
        { step: 'test', passed: true, detail: 'ok' },
      ], true),
      tier: 'full',
      noWriteGuard: false,
    });
    expect(run4.phase).toBe('VERIFIED_READY');
    expect(run4.verifyPassed).toBe(true);
    expect(run4.verifiedSha).toBe('head1');
    expect(run4.shouldWriteVerifyEvidence).toBe(true);

    // Mid-run HEAD change refuses VERIFIED_READY and verify-evidence write
    const midHead = resolveVerifyWorktreeJudgment({
      ...common,
      prev: null,
      preRunHeadSha: 'head0',
      currentResult: mkVr([{ step: 'build', passed: true, detail: 'ok' }], true),
      tier: 'full',
      noWriteGuard: false,
    });
    expect(midHead.phase).toBe('STARTED');
    expect(midHead.verifyPassed).toBeNull();
    expect(midHead.verifiedSha).toBeNull();
    expect(midHead.shouldWriteVerifyEvidence).toBe(false);
  });

  it('retains failures across fast/noWriteGuard/dirty-revert and rejects fast accept fallback on unresolved failure', async () => {
    const repo = makeTempDir();
    await runGit(repo, ['init', '-b', 'main']);
    await runGit(repo, ['config', 'user.name', 'Test']);
    await runGit(repo, ['config', 'user.email', 'test@example.com']);
    const cfg: CrucibleConfig = {
      ...structuredClone(DEFAULT_CONFIG),
      maxProductionLines: 0,
      maxTaskNetLines: 0,
      run: { defaultReview: false, verifyTier: 'fast', maxReviewFixes: 0 },
      verifyCommands: [
        { name: 'build', command: 'node -e "process.exit(0)"', tier: 'fast' },
        { name: 'test', command: `node -e "const fs = require('fs'); process.exit(fs.existsSync('fail.flag') ? 1 : 0)"`, tier: 'full' },
      ],
    };
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'a.ts'), 'export const A = 1;\n');
    fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'jr-demo', version: '0.1.0', type: 'module' }));
    fs.writeFileSync(path.join(repo, 'crucible.config.json'), JSON.stringify(cfg, null, 2));
    fs.writeFileSync(path.join(repo, '.gitignore'), '.crucible-runtime/\n');
    await runGit(repo, ['add', '.']);
    await runGit(repo, ['commit', '-m', 'init']);

    // Order 1: full FAIL(test) -> fast PASS -> noWriteGuard PASS -> fix commit + full PASS -> accept
    const wt = await startWorktree({ repoRoot: repo, slug: 'jr-order', initSpec: true });
    fs.writeFileSync(path.join(wt.worktreePath, 'src', 'a.ts'), 'export const A = 2;\n');
    fs.writeFileSync(path.join(wt.worktreePath, 'fail.flag'), '1');
    await runGit(wt.worktreePath, ['add', '.']);
    await runGit(wt.worktreePath, ['commit', '-m', 'failing change']);

    const fullFail = await verifyWorktreeTask({ repoRoot: repo, slug: 'jr-order', config: cfg, tier: 'full' });
    expect(fullFail.passed).toBe(false);
    expect(readTaskStatus(repo, 'jr-order')?.phase).toBe('VERIFY_FAILED');
    expect(readVerifyEvidenceReceipt(repo, 'jr-order')?.passed).toBe(false);

    const fastPass = await verifyWorktreeTask({ repoRoot: repo, slug: 'jr-order', config: cfg, tier: 'fast' });
    expect(fastPass.passed).toBe(true);
    expect(readTaskStatus(repo, 'jr-order')?.phase).toBe('VERIFY_FAILED');
    expect(readTaskStatus(repo, 'jr-order')?.verifyPassed).toBe(false);
    expect(readTaskStatus(repo, 'jr-order')?.verifiedSha).toBeNull();
    expect(readVerifyEvidenceReceipt(repo, 'jr-order')?.passed).toBe(false);

    const nwgPass = await verifyWorktreeTask({ repoRoot: repo, slug: 'jr-order', config: cfg, tier: 'fast', noWriteGuard: true });
    expect(nwgPass.passed).toBe(true);
    expect(readTaskStatus(repo, 'jr-order')?.phase).toBe('VERIFY_FAILED');

    // Even with forge.verifyTier='fast', acceptWorktree forces full verify on unresolved failure
    await expect(acceptWorktree({ repoRoot: repo, slug: 'jr-order' })).rejects.toThrow(/test/i);

    fs.unlinkSync(path.join(wt.worktreePath, 'fail.flag'));
    await runGit(wt.worktreePath, ['add', '-A']);
    await runGit(wt.worktreePath, ['commit', '-m', 'fix test']);
    const recovered = await verifyWorktreeTask({ repoRoot: repo, slug: 'jr-order', config: cfg, tier: 'full' });
    expect(recovered.passed).toBe(true);
    expect(readTaskStatus(repo, 'jr-order')?.phase).toBe('VERIFIED_READY');
    expect(readVerifyEvidenceReceipt(repo, 'jr-order')?.passed).toBe(true);
    await acceptWorktree({ repoRoot: repo, slug: 'jr-order' });

    // npm-scripts fallback with tier='fast' and scripts.test
    const fbRepo = makeTempDir();
    await runGit(fbRepo, ['init', '-b', 'main']);
    await runGit(fbRepo, ['config', 'user.name', 'Test']);
    await runGit(fbRepo, ['config', 'user.email', 'test@example.com']);
    const fbCfg: CrucibleConfig = { ...structuredClone(DEFAULT_CONFIG), maxProductionLines: 0, maxTaskNetLines: 0 };
    delete fbCfg.verifyCommands;
    fs.mkdirSync(path.join(fbRepo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(fbRepo, 'src', 'a.ts'), 'export const A = 1;\n');
    fs.writeFileSync(path.join(fbRepo, 'package.json'), JSON.stringify({
      name: 'fb-demo',
      version: '0.1.0',
      scripts: { build: 'node -e "process.exit(0)"', test: 'node -e "process.exit(0)"' },
    }));
    fs.writeFileSync(path.join(fbRepo, '.gitignore'), '.crucible-runtime/\n');
    await runGit(fbRepo, ['add', '.']);
    await runGit(fbRepo, ['commit', '-m', 'init']);
    await startWorktree({ repoRoot: fbRepo, slug: 'fb-fast', initSpec: true });
    const fbFast = await verifyWorktreeTask({ repoRoot: fbRepo, slug: 'fb-fast', config: fbCfg, tier: 'fast' });
    expect(fbFast.passed).toBe(true);
    expect(fbFast.steps.some((s) => s.detail === 'skipped (tier=fast fallback)')).toBe(true);
    expect(readTaskStatus(fbRepo, 'fb-fast')?.phase).toBe('STARTED');
    expect(readTaskStatus(fbRepo, 'fb-fast')?.verifyPassed).toBeNull();
    expect(readTaskStatus(fbRepo, 'fb-fast')?.verifiedSha).toBeNull();
    expect(readVerifyEvidenceReceipt(fbRepo, 'fb-fast')).toBeUndefined();
  });

  it('validates lockScope, lockConcurrency, and verifyLockLimits and supports worktree-scoped/semaphore verify locks', async () => {
    const parsed = parseConfig({
      verifyLockLimits: { dotnet: 2 },
      verifyCommands: [
        { name: 'a', command: 'node -e "process.exit(0)"', lockGroup: 'dotnet', lockScope: 'worktree', lockConcurrency: 2 },
        { name: 'b', command: 'node -e "process.exit(0)"', lockGroup: 'dotnet' },
      ],
    });
    expect(parsed.verifyLockLimits).toEqual({ dotnet: 2 });
    expect(parsed.verifyCommands?.[0]).toMatchObject({ lockGroup: 'dotnet', lockScope: 'worktree', lockConcurrency: 2 });
    expect(() => parseConfig({ verifyCommands: [{ name: 'a', command: 'echo ok', lockScope: 'global' }] })).toThrow(/lockScope/);
    expect(() => parseConfig({ verifyCommands: [{ name: 'a', command: 'echo ok', lockConcurrency: 0 }] })).toThrow(/lockConcurrency/);
    expect(() => parseConfig({ verifyLockLimits: { dotnet: 0 } })).toThrow(/verifyLockLimits\.dotnet/);
    expect(() => parseConfig({ verifyLockLimits: { 'bad group!': 2 } })).toThrow(/verifyLockLimits/);

    const repo = makeTempDir();
    // Worktree-scoped lock allows two distinct worktrees concurrently.
    let wtConcurrent = 0;
    let wtMaxConcurrent = 0;
    let bothInWt!: () => void;
    const wtEnteredBoth = new Promise<void>((r) => { bothInWt = r; });
    await Promise.all([
      withVerifyLock(repo, async () => {
        wtConcurrent += 1;
        wtMaxConcurrent = Math.max(wtMaxConcurrent, wtConcurrent);
        if (wtConcurrent === 2) bothInWt();
        await Promise.race([wtEnteredBoth, new Promise((r) => setTimeout(r, 200))]);
        wtConcurrent -= 1;
      }, { lockGroup: 'dotnet', lockScope: 'worktree', worktreePath: path.join(repo, 'wt-a') }),
      withVerifyLock(repo, async () => {
        wtConcurrent += 1;
        wtMaxConcurrent = Math.max(wtMaxConcurrent, wtConcurrent);
        if (wtConcurrent === 2) bothInWt();
        await Promise.race([wtEnteredBoth, new Promise((r) => setTimeout(r, 200))]);
        wtConcurrent -= 1;
      }, { lockGroup: 'dotnet', lockScope: 'worktree', worktreePath: path.join(repo, 'wt-b') }),
    ]);
    expect(wtMaxConcurrent).toBe(2);

    // Semaphore lock with maxConcurrency=2 lets 2 run simultaneously and blocks the 3rd.
    let semActive = 0;
    let semMaxActive = 0;
    let releaseFirstTwo!: () => void;
    const firstTwoGate = new Promise<void>((r) => { releaseFirstTwo = r; });
    let bothStarted!: () => void;
    const startedTwo = new Promise<void>((r) => { bothStarted = r; });
    const runSlot = (delayMs: number) =>
      withVerifyLock(repo, async () => {
        semActive += 1;
        semMaxActive = Math.max(semMaxActive, semActive);
        if (semActive === 2) bothStarted();
        await firstTwoGate;
        await new Promise((r) => setTimeout(r, delayMs));
        semActive -= 1;
      }, { lockGroup: 'sem-test', maxConcurrency: 2, timeoutMs: 5000 });
    const p1 = runSlot(10);
    const p2 = runSlot(10);
    await startedTwo;
    const p3 = runSlot(5);
    await new Promise((r) => setTimeout(r, 40));
    expect(semMaxActive).toBe(2);
    releaseFirstTwo();
    await Promise.all([p1, p2, p3]);
    expect(semMaxActive).toBe(2);

    // verifyWorkspace forwards lockScope and maxConcurrency/verifyLockLimits to withStepLock.
    const seenLockCalls: Array<{ group: string; lockScope?: string; maxConcurrency?: number }> = [];
    const vRes = await verifyWorkspace(repo, {
      maxProductionLines: 0,
      evaluatorTimeoutMs: 5000,
      verifyLockLimits: { dotnet: 3 },
      verifyCommands: [
        { name: 'step-a', command: 'node -e "process.exit(0)"', lockGroup: 'dotnet', lockScope: 'worktree' },
        { name: 'step-b', command: 'node -e "process.exit(0)"', lockGroup: 'dotnet', lockScope: 'repo', lockConcurrency: 1 },
      ],
    }, {
      withStepLock: async (group, fn, lockOpts) => {
        seenLockCalls.push({
          group,
          ...(lockOpts?.lockScope ? { lockScope: lockOpts.lockScope } : {}),
          ...(lockOpts?.maxConcurrency !== undefined ? { maxConcurrency: lockOpts.maxConcurrency } : {}),
        });
        return fn();
      },
    });
    expect(vRes.passed).toBe(true);
    expect(seenLockCalls).toEqual([
      { group: 'dotnet', lockScope: 'worktree', maxConcurrency: 3 },
      { group: 'dotnet', lockScope: 'repo', maxConcurrency: 1 },
    ]);
  });

  it('promotes matching tier=full steps when test files change or previously failed and runs them in fast tier', async () => {
    const cfg = {
      maxProductionLines: 0,
      evaluatorTimeoutMs: 5000,
      paths: { specs: 'documents/specifications', docs: 'documents', tests: 'simulation/Tests' },
      verifyCommands: [
        { name: 'build', command: 'node -e "process.exit(0)"', tier: 'fast' as const },
        { name: 'game-rocks-heavy', command: 'node -e "process.exit(0)"', tier: 'full' as const, whenChanged: ['simulation/Core/**', 'simulation/Tests/Rocks*.cs', 'engine/Tests/Rocks*.cs'] },
        { name: 'game-flora-heavy', command: 'node -e "process.exit(0)"', tier: 'full' as const, whenChanged: ['simulation/Flora/**', 'engine/Tests/Flora*.cs'] },
      ],
    };

    expect(resolvePromotedFullVerifySteps({ config: cfg, changedFiles: ['simulation/Core/Terrain.cs'] })).toEqual([]);
    expect(resolvePromotedFullVerifySteps({ config: cfg, changedFiles: ['simulation/Tests/RocksGeologyTests.cs'] })).toEqual(['game-rocks-heavy']);
    expect(resolvePromotedFullVerifySteps({ config: cfg, changedFiles: ['engine/Tests/FloraAuditTests.cs'] })).toEqual(['game-flora-heavy']);
    expect(resolvePromotedFullVerifySteps({
      config: cfg,
      changedFiles: ['simulation/Core/Terrain.cs'],
      prevVerificationSteps: [{ step: 'game-rocks-heavy', passed: false, durationMs: 10, detail: 'boom' }],
    })).toEqual(['game-rocks-heavy']);

    const repo = makeTempDir();
    const res = await verifyWorkspace(repo, cfg, {
      tier: 'fast',
      promoteFullSteps: ['game-rocks-heavy'],
      changedFiles: ['simulation/Tests/RocksGeologyTests.cs'],
    });
    expect(res.passed).toBe(true);
    const byName = new Map(res.steps.map((s) => [s.step, s]));
    expect(byName.get('build')?.skipped).toBeUndefined();
    expect(byName.get('game-rocks-heavy')?.skipped).toBeUndefined();
    expect(byName.get('game-flora-heavy')?.skipped).toBe(true);
  });

  it('parses and validates inspector live capture config (allowMcpTools, capturePresets, attachment caps)', () => {
    const parsed = parseConfig({
      inspector: {
        allowMcpTools: [
          'landscape-as-a-world-capture_capture/capture_screenshot',
          'mcp(landscape-as-a-world-capture_capture/capture_screenshot)',
          'mcp(landscape-as-a-world-capture_capture/record_movie)',
        ],
        capturePresets: [
          {
            id: 'sample-ultra-6views',
            label: 'Sample Ultra 6 Views',
            description: 'Captures 6 Ultra angles from the active session worktree.',
            command: 'node scripts/capture.mjs --out "{artifactDir}" --root "{targetDir}"',
            domains: ['engine'],
            timeoutMs: 120_000,
          },
        ],
        registerCapturedAttachments: true,
        maxRegisteredAttachments: 8,
      },
    });
    expect(parsed.inspector).toEqual({
      allowMcpTools: [
        'mcp(landscape-as-a-world-capture_capture/capture_screenshot)',
        'mcp(landscape-as-a-world-capture_capture/record_movie)',
      ],
      capturePresets: [
        {
          id: 'sample-ultra-6views',
          label: 'Sample Ultra 6 Views',
          description: 'Captures 6 Ultra angles from the active session worktree.',
          command: 'node scripts/capture.mjs --out "{artifactDir}" --root "{targetDir}"',
          domains: ['engine'],
          timeoutMs: 120_000,
        },
      ],
      registerCapturedAttachments: true,
      maxRegisteredAttachments: 8,
    });

    expect(normalizeInspectorMcpToolRule('srv/tool')).toBe('mcp(srv/tool)');
    expect(normalizeInspectorMcpToolRule('mcp(srv/*)')).toBe('mcp(srv/*)');

    for (const badRule of ['', '*', 'mcp(*)', 'mcp(*/*)', 'srv', 'mcp(srv/a/b)', 'bad server/tool', 'mcp(unclosed']) {
      expect(() => normalizeInspectorMcpToolRule(badRule)).toThrow();
    }

    expect(() => parseConfig({
      inspector: {
        capturePresets: [
          { id: 'dup', command: 'echo 1' },
          { id: 'dup', command: 'echo 2' },
        ],
      },
    })).toThrow(/Duplicate capture preset id/);

    expect(() => parseConfig({
      inspector: { capturePresets: [{ id: 'BAD_ID', command: 'echo 1' }] },
    })).toThrow();

    expect(() => parseConfig({
      inspector: { capturePresets: [{ id: 'fast-cap', command: 'echo 1', timeoutMs: 100 }] },
    })).toThrow();

    expect(() => parseConfig({
      inspector: { maxRegisteredAttachments: 33 },
    })).toThrow(/between 1 and 32/);
  });
});
