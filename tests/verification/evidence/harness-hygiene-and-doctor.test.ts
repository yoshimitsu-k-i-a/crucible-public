import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runCli } from '../../../src/cli.js';
import { DEFAULT_CONFIG, loadConfig } from '../../../src/config.js';
import {
  buildDashboardHealthSnapshot,
  buildDoctorDiagnostics,
  countDirectFilesWithExt,
  inspectWorkspaceHarness,
  readLatestTestProfileSummary,
} from '../../../src/observability/health/dashboard-health.js';
import { getForgeLogRelPath, runForgeTask } from '../../../src/execution/forge/forge.js';
import { saveKnowledgeCard } from '../../../src/intelligence/knowledge/knowledge-store.js';
import { auditOntologyCatalog } from '../../../src/governance/ontology/ontology-catalog.js';
import { auditRubricCatalog } from '../../../src/verification/review/rubric-catalog.js';
import { INIT_CRUCIBLE_MD, initWorkspace } from '../../../src/infrastructure/database/state-snapshot.js';
import type { CrucibleConfig } from '../../../src/types.js';
import type { UsageLedgerEntry } from '../../../src/observability/cost/usage-cost.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '../../..');
const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore cleanup error */ }
  }
});

function mkTempDir(prefix = 'crucible-hygiene-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFiles(root: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, ...rel.split('/'));
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'core.autocrlf=false', ...args], {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
  }).trim();
}

function initGitRepo(extraFiles: Record<string, string> = {}, cfgOverrides: Partial<CrucibleConfig> = {}): { root: string; config: CrucibleConfig } {
  const root = mkTempDir();
  git(root, 'init', '-b', 'main');
  git(root, 'config', 'user.name', 'Test');
  git(root, 'config', 'user.email', 'test@local');
  const config: CrucibleConfig = {
    ...structuredClone(DEFAULT_CONFIG),
    verifyCommands: [{ name: 'test', command: 'node -e "process.exit(0)"' }],
    ...cfgOverrides,
  };
  writeFiles(root, {
    'crucible.config.json': JSON.stringify(config, null, 2),
    'src/app.ts': 'export const value = 1;\n',
    ...extraFiles,
  });
  git(root, 'add', '.');
  git(root, 'commit', '-m', 'init');
  return { root, config };
}

function makeFakeAgyEnv(root: string): NodeJS.ProcessEnv {
  const fakeAgy = path.join(root, 'fake-agy.cmd');
  fs.writeFileSync(fakeAgy, '@echo off\n', 'utf8');
  return { ...process.env, CRUCIBLE_AGY_PATH: fakeAgy };
}

function makeUsageEntry(overrides: Partial<UsageLedgerEntry> & { id: string; slug: string }): UsageLedgerEntry {
  return {
    kind: 'usage',
    timestamp: '2026-12-10T00:00:00.000Z',
    feature: overrides.slug,
    role: 'run',
    provider: 'agy',
    model: 'gemini-pro-orchestrator-neon-xhigh',
    billing: 'subscription',
    rework: false,
    usage: { inputTokens: 100_000, cachedInputTokens: 0, outputTokens: 10_000 },
    ...overrides,
  };
}

describe('Zero-cost harness probe & doctor diagnostics', () => {
  it('surfaces advisory findings in buildDoctorDiagnostics and crucible doctor output (suppressed when off)', async () => {
    const dir = mkTempDir('crucible-th-doc-');
    const readFn = 'read' + 'FileSync';
    const cfg: CrucibleConfig = {
      ...structuredClone(DEFAULT_CONFIG),
      testQuality: { mode: 'advisory', maxTestToProdRatio: 1.0, maxLinesPerTestFile: 5 },
    };
    writeFiles(dir, {
      'crucible.config.json': JSON.stringify(cfg, null, 2),
      'src/app.ts': 'export const a = 1;\n'.repeat(4),
      'tests/app.test.ts': [
        `expect(fs.${readFn}('style.css', 'utf8')).toContain('color');`,
        'expect(1).toBe(1);',
        'expect(2).toBe(2);',
        'expect(3).toBe(3);',
        'expect(4).toBe(4);',
        'expect(5).toBe(5);',
      ].join('\n') + '\n',
      'docs/rubrics/review.md': '- [blocking] `review.ok` | Basic check\n',
      'docs/ontology/project.md': '# Ontology: Project\n- **Status:** active\n',
    });
    const env = makeFakeAgyEnv(dir);

    const diag = buildDoctorDiagnostics(dir, { config: cfg });
    const ids = diag.health.findings.map((f) => f.id);
    expect(ids).toContain('test-hygiene-ratio');
    expect(ids).toContain('test-hygiene-oversized-files');
    expect(ids).toContain('test-hygiene-mirror-patterns');
    for (const f of diag.health.findings.filter((x) => x.id.startsWith('test-hygiene-'))) {
      expect(f).toMatchObject({ category: 'verify', severity: 'warn', recommendedCommand: 'crucible doctor --md' });
      expect('targetTab' in f).toBe(false);
      expect('targetSubView' in f).toBe(false);
    }

    let jsonOut = '';
    expect(await runCli(['diagnose', '--json', '--repo', dir], { writeOut: (t) => { jsonOut += t; }, env })).toBe(0);
    const parsed = JSON.parse(jsonOut) as { testQuality: { testFiles: number; totalMirrorFindings: number; mode: string } };
    expect(parsed.testQuality.testFiles).toBe(1);
    expect(parsed.testQuality.totalMirrorFindings).toBe(1);
    expect(parsed.testQuality.mode).toBe('advisory');

    let textOut = '';
    expect(await runCli(['diagnose', '--repo', dir], { writeOut: (t) => { textOut += t; }, env })).toBe(0);
    expect(textOut).toContain('TestQuality: 6/4 LOC (1.50x, 1 files) | oversized=1 | mirrors=1 [advisory]');

    const offDiag = buildDoctorDiagnostics(dir, {
      config: { ...cfg, testQuality: { ...cfg.testQuality, mode: 'off' } },
    });
    expect(offDiag.health.findings.some((f) => f.id.startsWith('test-hygiene-'))).toBe(false);
    expect(offDiag.testQuality.warnings).toEqual([]);
  });

  it('inspectWorkspaceHarness reports zero counts on empty repo and accurate counts on populated repo', () => {
    const empty = mkTempDir('crucible-empty-');
    expect(countDirectFilesWithExt(path.join(empty, 'missing'), '.md')).toBe(0);
    const emptyHarness = inspectWorkspaceHarness(empty);
    expect(emptyHarness).toEqual({
      counts: { specs: 0, knowledge: 0, ontology: 0, rubrics: 0, subsystems: 0, trials: 0, discards: 0 },
      e2eEnabled: false,
      hasRubrics: false,
      hasOntology: false,
      hasKnowledge: false,
      hasConfiguredSubsystems: false,
      activeLayers: [],
      idleLayers: ['specs:0', 'knowledge:0', 'ontology:0', 'rubrics:0', 'subsystems:0', 'trials:0', 'discards:0', 'e2e:off'],
    });

    const pop = mkTempDir('crucible-pop-');
    const cfg: CrucibleConfig = {
      ...structuredClone(DEFAULT_CONFIG),
      subsystems: [{ id: 'core', globs: ['src/**'] }, { id: 'cli', globs: ['src/cli.ts'] }],
      e2e: { command: 'node -e "process.exit(0)"', enabled: true },
    };
    writeFiles(pop, {
      'specs/a.md': '# a\n',
      'specs/ignore.txt': 'x\n',
      'specs/nested/sub.md': '# nested\n',
      'docs/knowledge/k1.md': '# k1\n',
      'docs/ontology/o1.md': '# o1\n',
      'docs/rubrics/r1.md': '# r1\n',
      'docs/trials/t1.json': '{}\n',
      'docs/trials/t1.md': '# md\n',
      'docs/discards/d1.md': '# d1\n',
    });
    try {
      fs.symlinkSync(path.join(pop, 'specs', 'a.md'), path.join(pop, 'specs', 'sym.md'));
    } catch { /* symlink creation may require elevated privileges on Windows */ }

    const popHarness = inspectWorkspaceHarness(pop, cfg);
    expect(popHarness.counts).toEqual({
      specs: 1, knowledge: 1, ontology: 1, rubrics: 1, subsystems: 2, trials: 1, discards: 1,
    });
    expect(popHarness.e2eEnabled).toBe(true);
    expect(popHarness.hasRubrics && popHarness.hasOntology && popHarness.hasKnowledge && popHarness.hasConfiguredSubsystems).toBe(true);
    expect(popHarness.activeLayers).toEqual([
      'specs:1', 'knowledge:1', 'ontology:1', 'rubrics:1', 'subsystems:2', 'trials:1', 'discards:1', 'e2e:on',
    ]);
    expect(popHarness.idleLayers).toEqual([]);
  });

  it('readLatestTestProfileSummary parses valid profiles (capped to 5) and returns null for invalid inputs', () => {
    const missingDir = mkTempDir('crucible-tp-miss-');
    expect(readLatestTestProfileSummary(missingDir)).toBeNull();

    const invalidCases = [
      '{not-json',
      JSON.stringify({ schemaVersion: 'other-v1', mode: 'full' }),
      JSON.stringify({ schemaVersion: 'crucible-test-profile-v1', mode: 'bogus' }),
      JSON.stringify(['array']),
    ];
    for (const raw of invalidCases) {
      const dir = mkTempDir('crucible-tp-bad-');
      writeFiles(dir, { '.crucible-runtime/test-profile.json': raw });
      expect(readLatestTestProfileSummary(dir)).toBeNull();
    }

    const validDir = mkTempDir('crucible-tp-ok-');
    const files = Array.from({ length: 7 }, (_, i) => ({
      file: `tests/t${i}.test.ts`,
      durationMs: (7 - i) * 500,
      tests: 3,
      failed: i === 0 ? 1 : 0,
    }));
    writeFiles(validDir, {
      '.crucible-runtime/test-profile.json': JSON.stringify({
        schemaVersion: 'crucible-test-profile-v1',
        recordedAt: '2026-12-10T01:02:03.000Z',
        mode: 'scoped',
        reason: '2 changed files',
        selectedFileCount: 7,
        totalFileCount: 25,
        wallDurationMs: 4200,
        totalFileDurationMs: 14000,
        files,
      }),
    });
    const summary = readLatestTestProfileSummary(validDir);
    expect(summary).not.toBeNull();
    expect(summary!.mode).toBe('scoped');
    expect(summary!.selectedFileCount).toBe(7);
    expect(summary!.totalFileCount).toBe(25);
    expect(summary!.topSlowFiles).toHaveLength(5);
    expect(summary!.topSlowFiles[0]).toEqual({ file: 'tests/t0.test.ts', durationMs: 3500, tests: 3, failed: 1 });
  });

  it('buildDoctorDiagnostics computes EXEC vs CONSULT split, bottlenecks, and leaves buildDashboardHealthSnapshot unchanged', () => {
    const dir = mkTempDir('crucible-diag-');
    const entries: UsageLedgerEntry[] = [
      makeUsageEntry({
        id: 'u-exec-1', slug: 'task-a', role: 'run', durationMs: 10_000,
        verifySteps: [{ step: 'test', durationMs: 45_000, passed: true }],
      }),
      makeUsageEntry({
        id: 'u-exec-2', slug: 'task-b', role: 'worker', durationMs: 12_000,
        verifySteps: [{ step: 'test', durationMs: 35_000, passed: true }],
      }),
      makeUsageEntry({ id: 'u-consult-1', slug: 'consultation', role: 'plan' }),
      makeUsageEntry({ id: 'u-consult-2', slug: 'task-a', role: 'quick' }),
      makeUsageEntry({ id: 'u-consult-3', slug: 'chat-import', role: 'chat' }),
    ];
    writeFiles(dir, {
      'crucible.config.json': JSON.stringify({ ...DEFAULT_CONFIG }, null, 2),
      'docs/usage.jsonl': entries.map((e) => JSON.stringify(e)).join('\n') + '\n',
    });

    const fixedNow = Date.parse('2026-12-10T02:00:00.000Z');
    const snapBefore = buildDashboardHealthSnapshot(dir, { nowMs: fixedNow });
    const diagMissing = buildDoctorDiagnostics(dir, { nowMs: fixedNow });

    expect(Object.keys(snapBefore).sort()).toEqual([
      'ambient', 'blindAndEvaluators', 'findings', 'freshness', 'generatedAt', 'overallStatus', 'runtimeHygiene', 'verification',
    ]);
    expect(snapBefore.findings.some((f) => f.id === 'harness-missing-review-contract')).toBe(false);
    expect(diagMissing.health.findings.some((f) => f.id === 'harness-missing-review-contract' && f.severity === 'warn')).toBe(true);

    writeFiles(dir, {
      'docs/rubrics/review.md': '- [blocking] `review.ok` | Basic check\n',
      'docs/ontology/project.md': '# Ontology: Project\n- **Status:** active\n- **AppliesTo:** src/**\n- **Rubrics:** review.*\n',
    });
    const snapAfter = buildDashboardHealthSnapshot(dir, { nowMs: fixedNow });
    const diag = buildDoctorDiagnostics(dir, { nowMs: fixedNow });
    expect(diag.health).toEqual(snapAfter);
    expect(diag.costSplit.execRuns).toBe(2);
    expect(diag.costSplit.consultRuns).toBe(3);
    expect(diag.costSplit.grossJpy).toBeGreaterThan(0);
    expect(diag.costSplit.consultSharePct).toBeCloseTo(60, 1);
    expect(diag.costSplit.execSharePct).toBeCloseTo(40, 1);
    expect(diag.health.ambient.topBottleneck.source).toBe('verify-step');
    expect(diag.health.ambient.topBottleneck.label).toContain('test');
  });

  it('runForgeTask short-circuits unused layers and preserves active ontology/knowledge injection', async () => {
    // 1. Minimal repo: unused optional layers short-circuited
    const { root: minRoot, config: minCfg } = initGitRepo({
      'specs/min-task.md': [
        '# Specification: min-task',
        '- **Complexity:** simple',
        '',
        '## Target Scope',
        '- `src/app.ts`',
      ].join('\n'),
    });

    let minPrompt = '';
    await runForgeTask({
      repoRoot: minRoot,
      slug: 'min-task',
      config: minCfg,
      surgeonFn: async (req) => {
        minPrompt = req.prompt;
        writeFiles(req.worktreePath, { 'src/app.ts': 'export const value = 2;\n' });
        return { summary: 'updated app', filesTouched: ['src/app.ts'], conversationId: 'conv-min' };
      },
    });
    const minLog = fs.readFileSync(path.join(minRoot, getForgeLogRelPath('min-task')), 'utf8');
    expect(minLog).toContain('[harness] active=[specs:1] short-circuited=[rubrics, ontology, knowledge, subsystems, e2e]');
    expect(minPrompt).not.toContain('## Workspace Ontology');
    expect(minPrompt).not.toContain('## Relevant Knowledge Cards');

    // 2. Populated repo with ontology + knowledge active
    const { root: activeRoot, config: activeCfg } = initGitRepo({
      'docs/ontology/core.md': [
        '# Ontology: Core',
        '- **Status:** active',
        '- **AppliesTo:** src/**',
        '- **Rubrics:** none',
        '',
        '## Concepts',
        '- App: main entry',
        '',
        '## Invariants',
        '- Keep exports typed.',
      ].join('\n'),
      'specs/active-task.md': [
        '# Specification: active-task',
        '- **Complexity:** simple',
        '',
        '## Goal',
        'Update app value cleanly.',
        '',
        '## Target Scope',
        '- `src/app.ts`',
      ].join('\n'),
    });
    saveKnowledgeCard({
      repoRoot: activeRoot,
      id: 'app-rule',
      title: 'App Export Rule',
      kind: 'convention',
      anchors: ['src/app.ts'],
      body: 'Always export numeric constants from src/app.ts.',
    });
    git(activeRoot, 'add', '.');
    git(activeRoot, 'commit', '-m', 'add ontology and knowledge');

    let activePrompt = '';
    await runForgeTask({
      repoRoot: activeRoot,
      slug: 'active-task',
      config: activeCfg,
      surgeonFn: async (req) => {
        activePrompt = req.prompt;
        writeFiles(req.worktreePath, { 'src/app.ts': 'export const value = 3;\n' });
        return { summary: 'updated active app', filesTouched: ['src/app.ts'], conversationId: 'conv-act' };
      },
    });
    const activeLog = fs.readFileSync(path.join(activeRoot, getForgeLogRelPath('active-task')), 'utf8');
    expect(activeLog).toContain('[harness] active=[specs:1, knowledge:1, ontology:1] short-circuited=[rubrics, e2e]');
    expect(activePrompt).toContain('## Workspace Ontology');
    expect(activePrompt).toContain('## Relevant Knowledge Cards');
  });

  it('crucible doctor emits human diagnostics, --json payload, legacy output, and checks real repo', async () => {
    const dir = mkTempDir('crucible-doc-cli-');
    const entries: UsageLedgerEntry[] = [
      makeUsageEntry({
        id: 'd1', slug: 's1', role: 'run',
        verifySteps: [{ step: 'test', durationMs: 40_000, passed: true }],
      }),
      makeUsageEntry({ id: 'd2', slug: 'consultation', role: 'plan' }),
    ];
    writeFiles(dir, {
      'crucible.config.json': JSON.stringify({ maxProductionLines: 5000 }),
      'src/a.ts': 'export const a = 1;\n',
      'docs/usage.jsonl': entries.map((e) => JSON.stringify(e)).join('\n') + '\n',
      '.crucible-runtime/test-profile.json': JSON.stringify({
        schemaVersion: 'crucible-test-profile-v1',
        recordedAt: '2026-12-10T00:00:00.000Z',
        mode: 'full',
        reason: 'full run',
        selectedFileCount: 10,
        totalFileCount: 10,
        wallDurationMs: 5200,
        totalFileDurationMs: 8000,
        topSlowFiles: [{ file: 'tests/slow.test.ts', durationMs: 3100 }],
      }),
    });
    const env = makeFakeAgyEnv(dir);

    let humanOut = '';
    const humanCode = await runCli(['diagnose', '--repo', dir], { writeOut: (t) => { humanOut += t; }, env });
    expect(humanCode).toBe(0);
    expect(humanOut).not.toContain('Models:');
    for (const prefix of ['Node:', 'Production LOC:', 'Harness:', 'CostSplit:', 'Bottleneck:', 'TestProfile (full,', 'Diagnostics (']) {
      expect(humanOut).toContain(prefix);
    }

    let jsonOut = '';
    const jsonCode = await runCli(['diagnose', '--json', '--repo', dir], { writeOut: (t) => { jsonOut += t; }, env });
    expect(jsonCode).toBe(0);
    const parsed = JSON.parse(jsonOut) as Record<string, unknown>;
    for (const key of ['nodeVersion', 'repoRoot', 'productionLoc', 'harness', 'costSplit', 'testProfile', 'topBottleneck', 'findings']) {
      expect(parsed).toHaveProperty(key);
    }

    let realOut = '';
    const realCode = await runCli(['diagnose', '--json', '--repo', REPO_ROOT], { writeOut: (t) => { realOut += t; }, env });
    expect(realCode).toBe(0);
    const realJson = JSON.parse(realOut) as {
      harness: { activeLayers: string[]; idleLayers: string[] };
      findings: Array<{ id: string }>;
    };
    expect(realJson.harness.activeLayers.some((s) => s.startsWith('specs:'))).toBe(true);
    expect(realJson.harness.activeLayers.some((s) => s.startsWith('knowledge:'))).toBe(true);
    expect(realJson.harness.activeLayers.some((s) => s.startsWith('ontology:'))).toBe(true);
    expect(realJson.harness.activeLayers.some((s) => s.startsWith('rubrics:'))).toBe(true);
    expect(realJson.harness.activeLayers).toContain('subsystems:' + loadConfig(REPO_ROOT).subsystems!.length);
    expect(realJson.harness.activeLayers).toContain('e2e:on');
    expect(realJson.harness.idleLayers).not.toContain('e2e:off');
    expect(realJson.harness.idleLayers).not.toContain('subsystems:0');
    expect(realJson.findings.some((f) => f.id === 'harness-missing-review-contract')).toBe(false);
  });

  it('initWorkspace scaffolds review contracts cleanly on fresh repos and preserves existing ones', () => {
    expect(INIT_CRUCIBLE_MD).toContain('docs/rubrics/*.md');
    expect(INIT_CRUCIBLE_MD).toContain('docs/ontology/*.md');
    expect(INIT_CRUCIBLE_MD).toContain('crucible rules check');

    const fresh = mkTempDir('crucible-init-rc-');
    writeFiles(fresh, { 'src/app.ts': 'export const ok = true;\n' });
    const first = initWorkspace(fresh);
    expect(first.created).toEqual(expect.arrayContaining(['docs/rubrics/review.md', 'docs/ontology/project.md']));

    const rubricAudit = auditRubricCatalog({ repoRoot: fresh });
    const ontologyAudit = auditOntologyCatalog({ repoRoot: fresh, repoFiles: ['src/app.ts'] });
    expect(rubricAudit.errors).toEqual([]);
    expect(rubricAudit.warnings).toEqual([]);
    expect(ontologyAudit.errors).toEqual([]);
    expect(ontologyAudit.warnings).toEqual([]);

    const second = initWorkspace(fresh);
    expect(second.created).toEqual([]);
    expect(second.preserved).toEqual(expect.arrayContaining(['docs/rubrics/review.md', 'docs/ontology/project.md']));

    const custom = mkTempDir('crucible-init-rc-custom-');
    writeFiles(custom, {
      'docs/rubrics/custom.md': '- [blocking] `custom.one` | Custom rubric\n',
      'docs/ontology/custom.md': '# Ontology: Custom\n- **Status:** active\n- **AppliesTo:** src/**\n',
    });
    const customInit = initWorkspace(custom);
    expect(customInit.preserved).toEqual(expect.arrayContaining(['docs/rubrics/custom.md', 'docs/ontology/custom.md']));
    expect(fs.existsSync(path.join(custom, 'docs/rubrics/review.md'))).toBe(false);
    expect(fs.existsSync(path.join(custom, 'docs/ontology/project.md'))).toBe(false);
  });

  it.each([
    { hasRubrics: false, hasOntology: false, expectFinding: true, expectCmds: ['crucible rubric init review', 'crucible ontology init project'] },
    { hasRubrics: false, hasOntology: true, expectFinding: true, expectCmds: ['crucible rubric init review'] },
    { hasRubrics: true, hasOntology: false, expectFinding: true, expectCmds: ['crucible ontology init project'] },
    { hasRubrics: true, hasOntology: true, expectFinding: false, expectCmds: [] },
  ])('doctor reports harness-missing-review-contract (rubrics=$hasRubrics, ontology=$hasOntology)', async ({ hasRubrics, hasOntology, expectFinding, expectCmds }) => {
    const dir = mkTempDir('crucible-doc-rc-');
    writeFiles(dir, { 'crucible.config.json': JSON.stringify(DEFAULT_CONFIG, null, 2) });
    if (hasRubrics) writeFiles(dir, { 'docs/rubrics/review.md': '- [blocking] `review.ok` | Ok\n' });
    if (hasOntology) writeFiles(dir, { 'docs/ontology/project.md': '# Ontology: Project\n- **Status:** active\n' });

    const diag = buildDoctorDiagnostics(dir);
    const finding = diag.health.findings.find((f) => f.id === 'harness-missing-review-contract');
    let jsonOut = '';
    const code = await runCli(['diagnose', '--json', '--repo', dir], { writeOut: (s) => { jsonOut += s; }, env: makeFakeAgyEnv(dir) });
    expect(code).toBe(0);
    const jsonFinding = (JSON.parse(jsonOut) as { findings: Array<{ id: string; severity: string; detail: string }> }).findings
      .find((f) => f.id === 'harness-missing-review-contract');

    if (expectFinding) {
      expect(finding).toMatchObject({ category: 'freshness', severity: 'warn', title: 'Review contract not configured' });
      expect(jsonFinding?.severity).toBe('warn');
      for (const cmd of expectCmds) expect(jsonFinding?.detail).toContain(cmd);
    } else {
      expect(finding).toBeUndefined();
      expect(jsonFinding).toBeUndefined();
    }
  });
});
