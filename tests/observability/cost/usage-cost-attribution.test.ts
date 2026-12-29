import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG, loadConfig, normalizeWinPath } from '../../../src/config.js';
import { runForgeTask } from '../../../src/execution/forge/forge.js';
import { STATE_DB_REL_PATH, withStateDb } from '../../../src/infrastructure/database/state-db.js';
import { OVERVIEW_FILE_NAME, RUNTIME_OVERVIEW_REL_PATH } from '../../../src/infrastructure/database/state-snapshot.js';
import type { CrucibleConfig } from '../../../src/types.js';
import {
  backfillLifecycleFromGit,
  classifyFileArtifact,
  collectWorkspaceConversationUsage,
  computeCostReport,
  COST_REPORT_REL_PATH,
  extractSpecFeature,
  formatDurationCompact,
  formatOverviewCostLineFromTotals,
  importConversationUsage,
  parseDiffNumstatFiles,
  readAgyTranscriptUsage,
  readLedgerEntries,
  recordUsageEntry,
  renderCostCliSummary,
  renderCostReportMarkdown,
  resolveCrucibleRuntimeMeta,
  resolveTaskFeature,
  RUNTIME_COST_REPORT_REL_PATH,
  syncWorkspaceConversationUsage,
  updateUsageEntry,
  writeLedgerAndReport,
} from '../../../src/observability/cost/usage-cost.js';
import { acceptWorktree, discardWorktree, runGit, startWorktree } from '../../../src/execution/worktree/worktree.js';
import { cleanupTempDirs, createUsageCostTempRepoFactory, REPO_ROOT } from '../../helpers/git-repo-fixture.js';

const tempDirs: string[] = [];
const usageCostRepoFactory = createUsageCostTempRepoFactory();
const initTempGitRepo = () => usageCostRepoFactory.initTempGitRepo(tempDirs);

function makeTempDir(prefix = 'crucible-cost-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeTranscript(brainDir: string, convId: string, rows: Array<Record<string, unknown>>): void {
  const p = path.join(brainDir, convId, '.system_generated', 'logs', 'transcript.jsonl');
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`, 'utf8');
}

afterEach(() => cleanupTempDirs(tempDirs));
afterAll(() => usageCostRepoFactory.dispose());

describe('Artifact Attribution, 2-Axis Rework, Version Telemetry & Model Breakdown', () => {
  it('validates cost.artifacts strictly, keeps DEFAULT_CONFIG repo-agnostic, and classifies files with first-match-wins', () => {
    expect(DEFAULT_CONFIG.cost).toBeUndefined();
    const rootCfg = loadConfig(REPO_ROOT);
    expect(rootCfg.cost?.artifacts?.map((a) => a.id)).toEqual(['chat-ui', 'cost-ledger', 'runners', 'core-harness', 'docs-config']);

    const dir = makeTempDir('crucible-art-cfg-');
    const cfgPath = path.join(dir, 'crucible.config.json');
    fs.writeFileSync(cfgPath, JSON.stringify({ cost: { usdToJpy: 150 } }));
    expect(loadConfig(dir).cost?.artifacts).toBeUndefined();

    const rules = rootCfg.cost!.artifacts!;
    expect(classifyFileArtifact('vscode-extension\\src\\chat\\chat-view.ts', rules)).toBe('chat-ui');
    expect(classifyFileArtifact('./tests/vscode-extension.test.ts', rules)).toBe('chat-ui');
    expect(classifyFileArtifact('src/usage-cost.ts', rules)).toBe('cost-ledger');
    expect(classifyFileArtifact('src/usage-cost-core.ts', rules)).toBe('cost-ledger');
    expect(classifyFileArtifact('src/usage-cost-report.ts', rules)).toBe('cost-ledger');
    expect(classifyFileArtifact('tests/usage-cost-roi.test.ts', rules)).toBe('cost-ledger');
    expect(classifyFileArtifact('src/runners/agy-runner.ts', rules)).toBe('runners');
    expect(classifyFileArtifact('tests/runners.test.ts', rules)).toBe('runners');
    expect(classifyFileArtifact('src/cli.ts', rules)).toBe('core-harness');
    expect(classifyFileArtifact('scripts/package-vsix.mjs', rules)).toBe('core-harness');
    expect(classifyFileArtifact('crucible.config.json', rules)).toBe('docs-config');
    expect(classifyFileArtifact('assets/logo.png', rules)).toBe('unclassified');

    // Repo-agnostic fallback when artifacts omitted or empty
    expect(classifyFileArtifact('./src\\nested/file.ts')).toBe('src');
    expect(classifyFileArtifact('README.md', [])).toBe('root');
    expect(classifyFileArtifact('', rules)).toBe('unclassified');

    for (const badArtifacts of [
      'not-an-array',
      [{ id: 'Bad_Id', globs: ['src/**'] }],
      [{ id: 'dup', globs: ['src/**'] }, { id: 'dup', globs: ['tests/**'] }],
      [{ id: 'empty-globs', globs: [] }],
      [{ id: 'bad-glob', globs: [''] }],
      [{ id: 'bad-label', label: '   ', globs: ['src/**'] }],
    ]) {
      fs.writeFileSync(cfgPath, JSON.stringify({ cost: { artifacts: badArtifacts } }));
      expect(() => loadConfig(dir)).toThrow();
    }
  });

  it('extracts transcript artifacts and referencedSlugs via collectWorkspaceConversationUsage', () => {
    const repo = makeTempDir('crucible-attr-repo-');
    const otherRepo = makeTempDir('crucible-attr-other-');
    const brainDir = makeTempDir('crucible-attr-brain-');
    const rules = loadConfig(REPO_ROOT).cost!.artifacts!;
    const normRepo = repo.replace(/\\/g, '/');
    const normOther = otherRepo.replace(/\\/g, '/');

    writeTranscript(brainDir, 'conv-attr', [
      { step_index: 0, type: 'USER_INPUT', content: `You are the Crucible Consultation Room partner. Review ${normRepo}/specs/alpha-task.md and ${normOther}/specs/foreign-slug.md` },
      { step_index: 1, type: 'PLANNER_RESPONSE', model: 'gemini-pro-orchestrator-neon', input_tokens: 1_000, cache_read_tokens: 2_000, output_tokens: 100, tool_calls: [
        { name: 'read_file', args: { Path: JSON.stringify(path.join(repo, 'src', 'usage-cost.ts')) } },
        { name: 'read_file', args: { TargetFile: `'${normRepo}/.crucible-runtime/worktrees/beta-task/src/runners/codex-runner.ts'` } },
        { name: 'find_by_name', args: { SearchPath: `${normRepo}/vscode-extension` } },
        { name: 'read_file', args: { Path: `${normRepo}/overview.md` } },
        { name: 'read_file', args: { Path: `${normRepo}/docs/usage.jsonl` } },
        { name: 'read_file', args: { Path: `${normRepo}/docs/trials/gamma-task.md` } },
        { name: 'read_file', args: { Path: `${normRepo}/specs/consultation.md` } },
        { name: 'read_file', args: { Path: `${normOther}/scripts/ignored.mjs` } },
      ] },
      { step_index: 2, type: 'GENERIC', content: 'Noise stdout: specs/noise-slug.md .crucible-runtime/worktrees/noise-wt/src/cli.ts' },
    ]);

    const collected = collectWorkspaceConversationUsage({
      repoRoot: repo,
      brainDir,
      sinceHours: 24,
      config: { ...DEFAULT_CONFIG, cost: { ...DEFAULT_CONFIG.cost, artifacts: rules } },
    });
    expect(collected.entries).toHaveLength(1);
    expect(collected.entries[0]).toMatchObject({
      slug: 'consultation',
      role: 'plan',
      referencedSlugs: ['alpha-task', 'beta-task'],
      artifacts: ['chat-ui', 'cost-ledger', 'runners'],
    });
  });

  it('parses diff numstat files, stamps runtime meta, and tracks 2-axis rework, version comparison, and model breakdown', async () => {
    // parseDiffNumstatFiles handles renames, binary files, and governance exclusions
    const numstatSample = [
      '12\t3\tsrc/{old => new}/mod.ts',
      '4\t1\tspecs/task-a.md',
      '10\t2\toverview.md',
      '-\t-\tassets/icon.png',
      '7\t5\tREADME.md',
    ].join('\n');
    expect(parseDiffNumstatFiles(numstatSample)).toEqual([
      { filePath: 'src/new/mod.ts', added: 12, deleted: 3 },
      { filePath: 'README.md', added: 7, deleted: 5 },
    ]);

    // Runtime meta resolves package.json version & short SHA (and omits SHA cleanly outside git)
    const rootPkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')) as { version: string };
    const extPkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'vscode-extension', 'package.json'), 'utf8')) as { version: string };
    const repoMeta = resolveCrucibleRuntimeMeta(REPO_ROOT);
    expect(repoMeta.crucibleVersion).toBe(rootPkg.version);
    expect(rootPkg.version).toBe(extPkg.version);
    expect(rootPkg.version).toMatch(/^\d+\.\d+\.\d+/);
    expect(repoMeta.crucibleSha).toMatch(/^[0-9a-f]+$/i);

    const nonGitDir = makeTempDir('crucible-nongit-');
    fs.writeFileSync(path.join(nonGitDir, 'package.json'), JSON.stringify({ name: 'tmp', version: '9.9.9' }));
    expect(resolveCrucibleRuntimeMeta(nonGitDir)).toEqual({ crucibleVersion: '9.9.9' });

    // Multi-artifact + multi-commit churn + version comparison + consultation attribution end-to-end
    const { repo } = await initTempGitRepo();
    const emptyBrainDir = makeTempDir('crucible-empty-brain-');
    const rules = loadConfig(REPO_ROOT).cost!.artifacts!;
    const cfg: CrucibleConfig = {
      ...loadConfig(repo),
      cost: {
        usdToJpy: 160,
        artifacts: rules,
        modelRates: { 'custom-argon': { inputPer1M: 1, cachedInputPer1M: 0.1, outputPer1M: 5 } },
      },
    };
    fs.writeFileSync(path.join(repo, 'crucible.config.json'), JSON.stringify(cfg, null, 2));
    await runGit(repo, ['add', 'crucible.config.json']);
    await runGit(repo, ['commit', '-m', 'configure artifacts']);

    // Legacy unversioned entry (missing crucibleVersion, crucibleSha, artifacts, deletedLines, changedFiles)
    const legacyEntry = {
      id: 'legacy-1', kind: 'usage' as const, timestamp: '2026-11-10T01:00:00Z',
      slug: 'legacy-task', feature: 'legacy-feat', role: 'run' as const, provider: 'agy' as const,
      model: 'gemini-4-argon', billing: 'subscription' as const, rework: false,
      usage: { inputTokens: 100_000, cachedInputTokens: 0, outputTokens: 10_000 },
    };
    const legacyLifecycle = {
      id: 'legacy-l1', kind: 'lifecycle' as const, timestamp: '2026-11-10T02:00:00Z',
      event: 'merge' as const, slug: 'legacy-task', feature: 'legacy-feat', deliveredLines: 10,
      changedFiles: ['scripts/legacy.mjs'],
    };

    // Task A (version 0.1.0): touches src/usage-cost.ts (10 added) + src/runners/r1.ts (10 added) => 50/50 split
    fs.writeFileSync(path.join(repo, 'specs', 'task-a.md'), '# Task A\n- **Feature:** feat-a\n');
    await runGit(repo, ['add', 'specs/task-a.md']);
    await runGit(repo, ['commit', '-m', 'add spec a']);
    const wtA = await startWorktree({ repoRoot: repo, slug: 'task-a' });
    fs.mkdirSync(path.join(wtA.worktreePath, 'src', 'runners'), { recursive: true });
    fs.writeFileSync(path.join(wtA.worktreePath, 'src', 'usage-cost.ts'), Array.from({ length: 10 }, (_, i) => `export const U${i} = ${i};`).join('\n') + '\n');
    fs.writeFileSync(path.join(wtA.worktreePath, 'src', 'runners', 'r1.ts'), Array.from({ length: 10 }, (_, i) => `export const R${i} = ${i};`).join('\n') + '\n');
    await runGit(wtA.worktreePath, ['add', '.']);
    await runGit(wtA.worktreePath, ['commit', '-m', 'feat(task-a): add cost & runner']);
    recordUsageEntry(repo, {
      slug: 'task-a', role: 'run', provider: 'agy', model: 'gemini-pro-orchestrator-argon',
      usage: { inputTokens: 200_000, cachedInputTokens: 200_000, outputTokens: 20_000 },
      timestamp: '2026-11-15T01:00:00Z', crucibleVersion: '0.1.0', crucibleSha: 'aaa1111',
    }, cfg);
    await acceptWorktree({ repoRoot: repo, slug: 'task-a', crucibleVersion: '0.1.0', crucibleSha: 'aaa1111', brainDir: emptyBrainDir });

    // Task B (version 0.2.0): overwrites 4 lines & adds 6 lines in src/usage-cost.ts -> Axis 2 churn, plus forge-fix -> Axis 1 internal rework
    fs.writeFileSync(path.join(repo, 'specs', 'task-b.md'), '# Task B\n- **Feature:** feat-b\n');
    await runGit(repo, ['add', 'specs/task-b.md']);
    await runGit(repo, ['commit', '-m', 'add spec b']);
    const wtB = await startWorktree({ repoRoot: repo, slug: 'task-b' });
    const costLines = fs.readFileSync(path.join(wtB.worktreePath, 'src', 'usage-cost.ts'), 'utf8').trimEnd().split('\n');
    const updatedCost = [...costLines.slice(0, 6), ...Array.from({ length: 6 }, (_, i) => `export const B${i} = ${i};`)].join('\n') + '\n';
    fs.writeFileSync(path.join(wtB.worktreePath, 'src', 'usage-cost.ts'), updatedCost);
    await runGit(wtB.worktreePath, ['add', '.']);
    await runGit(wtB.worktreePath, ['commit', '-m', 'feat(task-b): churn cost-ledger']);
    recordUsageEntry(repo, {
      slug: 'task-b', role: 'run', provider: 'agy', model: 'custom-argon',
      usage: { inputTokens: 100_000, cachedInputTokens: 400_000, outputTokens: 10_000 },
      timestamp: '2026-11-18T01:00:00Z', crucibleVersion: '0.2.0', crucibleSha: 'bbb2222',
    }, cfg);
    recordUsageEntry(repo, {
      slug: 'task-b', role: 'run-fix', provider: 'codex', model: 'gpt-oss-120b-medium', rework: true,
      usage: { inputTokens: 100_000, cachedInputTokens: 0, outputTokens: 20_000 },
      timestamp: '2026-11-18T02:00:00Z', crucibleVersion: '0.2.0', crucibleSha: 'bbb3333',
    }, cfg);
    await acceptWorktree({ repoRoot: repo, slug: 'task-b', crucibleVersion: '0.2.0', crucibleSha: 'bbb3333', brainDir: emptyBrainDir });

    // Verify acceptWorktree stamped deletedLines, changedFiles, artifacts, crucibleVersion, crucibleSha
    const ledgerAfterB = readLedgerEntries(repo);
    const acceptB = ledgerAfterB.find((e) => e.kind === 'lifecycle' && e.event === 'merge' && e.slug === 'task-b');
    expect(acceptB?.kind === 'lifecycle' && acceptB.deletedLines).toBe(4);
    expect(acceptB?.kind === 'lifecycle' && acceptB.deliveredLines).toBe(6);
    expect(acceptB?.kind === 'lifecycle' && acceptB.changedFiles).toEqual(['src/usage-cost.ts']);
    expect(acceptB?.kind === 'lifecycle' && acceptB.artifacts).toEqual(['cost-ledger']);
    expect(acceptB?.crucibleVersion).toBe('0.2.0');
    expect(acceptB?.crucibleSha).toBe('bbb3333');

    // Consultation auto-attribution via transcript + unattributed consultation + discard stamping
    const brainDir = makeTempDir('crucible-art-brain-');
    const latestConsultTs = new Date(Date.now() + 60_000).toISOString();
    writeTranscript(brainDir, 'consult-ref-only', [
      { step_index: 0, type: 'USER_INPUT', created_at: '2026-11-18T03:00:00Z', content: `Discuss specs/task-a.md` },
      { step_index: 1, type: 'PLANNER_RESPONSE', created_at: latestConsultTs, model: 'gemini-pro-orchestrator-neon', input_tokens: 50_000, cache_read_tokens: 50_000, output_tokens: 5_000 },
    ]);
    const impRef = importConversationUsage({
      repoRoot: repo, conversationId: 'consult-ref-only', slug: 'consultation', role: 'plan',
      brainDir, config: cfg, crucibleVersion: '0.2.0', crucibleSha: 'bbb4444',
    });
    expect(impRef.entry?.referencedSlugs).toEqual(['task-a']);
    expect(impRef.entry?.artifacts).toBeUndefined();
    expect(impRef.entry?.crucibleVersion).toBe('0.2.0');

    writeTranscript(brainDir, 'consult-unattr', [
      { step_index: 0, type: 'USER_INPUT', created_at: '2026-11-18T04:00:00Z', content: 'General brainstorming.' },
      { step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-11-18T04:01:00Z', model: 'claude-opus-5-5', input_tokens: 10_000, cache_read_tokens: 0, output_tokens: 1_000, total_cost_usd: 0.25 },
    ]);
    importConversationUsage({
      repoRoot: repo, conversationId: 'consult-unattr', slug: 'consultation', role: 'plan',
      brainDir, config: cfg, crucibleVersion: '0.2.0', crucibleSha: 'bbb4444',
    });

    // Combine with legacy unversioned entries for versionRows + artifactRows verification
    const combinedEntries = [legacyEntry, legacyLifecycle, ...readLedgerEntries(repo)];
    const report = computeCostReport(repo, { config: cfg, entries: combinedEntries });

    // Reconciliation invariant: sum(artifactRows.totalJpy) == totals.grossJpy (and versionRows, modelRows)
    const sumArtJpy = report.artifactRows.reduce((s, r) => s + r.totalJpy, 0);
    const sumVerJpy = report.versionRows.reduce((s, r) => s + r.grossJpy, 0);
    const sumModJpy = report.modelRows.reduce((s, r) => s + r.grossJpy, 0);
    expect(sumArtJpy).toBeCloseTo(report.totals.grossJpy, 6);
    expect(sumVerJpy).toBeCloseTo(report.totals.grossJpy, 6);
    expect(sumModJpy).toBeCloseTo(report.totals.grossJpy, 6);

    const costLedgerRow = report.artifactRows.find((r) => r.artifact === 'cost-ledger')!;
    const runnersRow = report.artifactRows.find((r) => r.artifact === 'runners')!;
    const unattrRow = report.artifactRows.find((r) => r.artifact === 'consultation-unattributed')!;
    expect(costLedgerRow.addedLines).toBe(16);
    expect(costLedgerRow.deletedLines).toBe(4);
    expect(costLedgerRow.netLines).toBe(12);
    expect(costLedgerRow.churnRatePct).toBeCloseTo(25, 5);
    expect(costLedgerRow.directJpy).toBeGreaterThan(0);
    expect(costLedgerRow.consultJpy).toBeGreaterThan(0);
    expect(costLedgerRow.internalReworkJpy).toBeGreaterThan(0);
    expect(costLedgerRow.internalReworkRatePct).toBeGreaterThan(0);
    expect(runnersRow.addedLines).toBe(10);
    expect(runnersRow.consultJpy).toBeCloseTo(costLedgerRow.consultJpy, 6);
    expect(unattrRow.consultJpy).toBeCloseTo(0.25 * 160, 6);

    // Version comparison: unversioned, 0.1.0, 0.2.0
    expect(report.versionRows.map((v) => v.version)).toEqual(['unversioned', '0.1.0', '0.2.0']);
    const v01 = report.versionRows.find((v) => v.version === '0.1.0')!;
    const v02 = report.versionRows.find((v) => v.version === '0.2.0')!;
    expect(v01.latestSha).toBe('aaa1111');
    expect(v01.acceptedTasks).toBe(1);
    expect(v01.deliveredLines).toBe(20);
    expect(v02.latestSha).toBe('bbb4444');
    expect(v02.acceptedTasks).toBe(1);
    expect(v02.deliveredLines).toBe(6);
    expect(v02.reworkRatePct).toBeGreaterThan(0);

    // Model breakdown & sources
    expect(report.modelRows.find((m) => m.model === 'custom-argon')?.rateSource).toBe('custom');
    expect(report.modelRows.find((m) => m.model === 'claude-opus-5-5')?.rateSource).toBe('reported');
    expect(report.modelRows.find((m) => m.model === 'gpt-oss-120b-medium')).toMatchObject({ rateSource: 'built-in', inputPer1M: 0.2, outputPer1M: 0.8 });

    // Markdown sections 5, 6, 7 and zero '$' signs
    const md = renderCostReportMarkdown(report);
    expect(md).toContain('## 5. Artifact別 コスト・チャーン・効率 (2軸手戻り)');
    expect(md).toContain('## 6. Crucible バージョン別 効率比較');
    expect(md).toContain('## 7. Model別 内訳・適用単価');
    expect(md).not.toContain('$');

    // CLI integration: --role triage, --artifact, --version

    writeTranscript(brainDir, 'triage-conv', [
      { step_index: 0, type: 'PLANNER_RESPONSE', created_at: '2026-11-18T05:00:00Z', model: 'gemini-flash-worker-agy', input_tokens: 10_000, cache_read_tokens: 0, output_tokens: 1_000, tool_calls: [{ name: 'read_file', args: { Path: `${repo.replace(/\\/g, '/')}/src/runners/r1.ts` } }] },
    ]);
    const cliTriage = spawnSync(
      process.execPath,
      [path.join(REPO_ROOT, 'dist', 'cli.js'), 'cost', 'import', 'triage-conv', '--repo', repo, '--slug', 'consultation', '--role', 'quick'],
      { encoding: 'utf8', env: { ...process.env, CRUCIBLE_AGY_BRAIN_DIR: brainDir } },
    );
    expect(cliTriage.status).toBe(0);
    expect(cliTriage.stdout).toContain('Imported triage-conv');

    const cliArt = spawnSync(
      process.execPath,
      [path.join(REPO_ROOT, 'dist', 'cli.js'), 'cost', '--repo', repo, '--artifact', 'runners', '--json'],
      { encoding: 'utf8' },
    );
    expect(cliArt.status).toBe(0);
    const artJson = JSON.parse(cliArt.stdout) as ReturnType<typeof computeCostReport>;
    expect(artJson.artifactRows.map((r) => r.artifact)).toEqual(['runners']);
    expect(artJson.artifactRows[0]!.totalJpy).toBeCloseTo(artJson.totals.grossJpy, 6);
    expect(artJson.roleBreakdown.map((r) => r.role)).toContain('quick');

    const cliVer = spawnSync(
      process.execPath,
      [path.join(REPO_ROOT, 'dist', 'cli.js'), 'cost', '--repo', repo, '--version', '0.1.0', '--json'],
      { encoding: 'utf8' },
    );
    expect(cliVer.status).toBe(0);
    const verJson = JSON.parse(cliVer.stdout) as ReturnType<typeof computeCostReport>;
    expect(verJson.versionRows.map((v) => v.version)).toEqual(['0.1.0']);

    // Discard stamps runtime meta too, and multi-entry non-accepted tasks preserve all artifact weights
    fs.writeFileSync(path.join(repo, 'specs', 'discard-meta.md'), '# Discard Meta\n');
    await startWorktree({ repoRoot: repo, slug: 'discard-meta' });
    recordUsageEntry(repo, { slug: 'discard-meta', role: 'worker', provider: 'agy', model: 'gemini-4-argon', usage: { inputTokens: 100_000, cachedInputTokens: 0, outputTokens: 10_000 }, artifacts: ['core-harness'], crucibleVersion: '0.3.0', crucibleSha: 'ccc4444' }, cfg);
    recordUsageEntry(repo, { slug: 'discard-meta', role: 'worker', provider: 'agy', model: 'gemini-4-argon', usage: { inputTokens: 100_000, cachedInputTokens: 0, outputTokens: 10_000 }, artifacts: ['runners'], crucibleVersion: '0.3.0', crucibleSha: 'ccc4444' }, cfg);
    await discardWorktree({ repoRoot: repo, slug: 'discard-meta', reason: 'Test meta stamp', crucibleVersion: '0.3.0', crucibleSha: 'ccc5555', brainDir: emptyBrainDir });
    const discEntry = readLedgerEntries(repo).find((e) => e.kind === 'lifecycle' && e.event === 'cancel' && e.slug === 'discard-meta');
    expect(discEntry?.crucibleVersion).toBe('0.3.0');
    expect(discEntry?.crucibleSha).toBe('ccc5555');
    const discReport = computeCostReport(repo, { config: cfg, slug: 'discard-meta' });
    expect(discReport.artifactRows.map((r) => r.artifact).sort()).toEqual(['core-harness', 'runners']);
    expect(discReport.artifactRows[0]!.totalJpy).toBeCloseTo(discReport.artifactRows[1]!.totalJpy, 6);
  });

  it('accounts for forge-resume, 2nd+ distinct surgeon conversations, rework breakdown, auto-sync tagging, and CLI import --role forge-resume', async () => {
    const { repo, config } = await initTempGitRepo();
    const brainDir = makeTempDir('crucible-resume-brain-');

    // 1. Direct & distinct-conversation surgeon accounting + rework breakdown invariant
    recordUsageEntry(repo, { slug: 'resume-task', feature: 'resume-feat', role: 'worker', provider: 'agy', model: 'gemini-pro-orchestrator-neon', usage: { inputTokens: 100_000, cachedInputTokens: 0, outputTokens: 10_000, conversationId: 'conv-s1' }, timestamp: '2026-11-20T01:00:00Z' }, config);
    recordUsageEntry(repo, { slug: 'resume-task', feature: 'resume-feat', role: 'worker', provider: 'agy', model: 'gemini-pro-orchestrator-neon', usage: { inputTokens: 50_000, cachedInputTokens: 0, outputTokens: 5_000, conversationId: 'conv-s1' }, timestamp: '2026-11-20T01:01:00Z' }, config);
    recordUsageEntry(repo, { slug: 'resume-task', feature: 'resume-feat', role: 'worker', provider: 'agy', model: 'gemini-pro-orchestrator-neon', usage: { inputTokens: 200_000, cachedInputTokens: 0, outputTokens: 20_000, conversationId: 'conv-s2' }, timestamp: '2026-11-20T01:02:00Z' }, config);
    recordUsageEntry(repo, { slug: 'resume-task', feature: 'resume-feat', role: 'run-resume', provider: 'agy', model: 'gemini-pro-orchestrator-neon', rework: true, usage: { inputTokens: 100_000, cachedInputTokens: 0, outputTokens: 10_000, conversationId: 'conv-s3' }, timestamp: '2026-11-20T01:03:00Z' }, config);
    recordUsageEntry(repo, { slug: 'resume-task', feature: 'resume-feat', role: 'run-fix', provider: 'agy', model: 'gemini-pro-orchestrator-neon', rework: true, usage: { inputTokens: 100_000, cachedInputTokens: 0, outputTokens: 10_000 }, timestamp: '2026-11-20T01:04:00Z' }, config);
    recordUsageEntry(repo, { slug: 'disc-task', feature: 'disc-feat', role: 'run', provider: 'agy', model: 'gemini-pro-orchestrator-neon', usage: { inputTokens: 100_000, cachedInputTokens: 0, outputTokens: 10_000 }, timestamp: '2026-11-20T01:05:00Z' }, config);
    withStateDb(repo, (db) => {
      db.insertLedgerEntries([{ id: 'lc-disc-1', kind: 'lifecycle', timestamp: '2026-11-20T01:06:00Z', event: 'cancel', slug: 'disc-task', feature: 'disc-feat', reason: 'abandoned' }]);
    });

    const report = computeCostReport(repo, { config });
    expect(report.totals.resumeReworkJpy).toBeGreaterThan(0);
    expect(report.totals.fixReworkJpy).toBeGreaterThan(0);
    expect(report.totals.discardReworkJpy).toBeGreaterThan(0);
    expect(report.totals.discardReworkJpy + report.totals.resumeReworkJpy + report.totals.fixReworkJpy).toBeCloseTo(report.totals.reworkJpy, 6);
    const resFeat = report.featureRows.find((r) => r.feature === 'resume-feat')!;
    expect(resFeat.resumeRuns).toBe(2);
    expect(resFeat.fixRuns).toBe(1);
    expect(report.roleBreakdown.map((r) => r.role)).toContain('run-resume');

    const md = renderCostReportMarkdown(report);
    expect(md).toContain('中断再開 ¥');
    expect(md).toContain('検証修正 ¥');
    expect(md).toContain('廃棄 ¥');
    expect(md).toContain('実行 (forge/resume/fix/blind/discard/chat)');
    expect(md).toContain('| 0/2/1/0/0/0 |');
    expect(md).not.toContain('$');

    // 2. collectWorkspaceConversationUsage auto-tags 2nd distinct surgeon conversation (even if sorted earlier by folder name), keeps same conv non-rework, resets attempt after discard
    const normRepo = repo.replace(/\\/g, '/');
    writeTranscript(brainDir, 'zzz-first', [
      { step_index: 0, type: 'USER_INPUT', created_at: '2026-11-20T02:00:00Z', content: `Work in ${normRepo}/.crucible-runtime/worktrees/auto-res` },
      { step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-11-20T02:01:00Z', model: 'gemini-pro-orchestrator-neon', input_tokens: 10_000, cache_read_tokens: 0, output_tokens: 1_000 },
    ]);
    writeTranscript(brainDir, 'aaa-second', [
      { step_index: 0, type: 'USER_INPUT', created_at: '2026-11-20T02:02:00Z', content: `Work in ${normRepo}/.crucible-runtime/worktrees/auto-res` },
      { step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-11-20T02:03:00Z', model: 'gemini-pro-orchestrator-neon', input_tokens: 20_000, cache_read_tokens: 0, output_tokens: 2_000 },
    ]);

    const collected1 = collectWorkspaceConversationUsage({ repoRoot: repo, brainDir, sinceHours: 0, config });
    expect(collected1.entries.map((e) => ({ id: e.usage.conversationId, role: e.role, rework: e.rework }))).toEqual([
      { id: 'aaa-second', role: 'run-resume', rework: true },
      { id: 'zzz-first', role: 'worker', rework: false },
    ]);

    // Incremental step on zzz-first stays role: 'worker', rework: false; new conv after discard starts fresh as 'surgeon'
    writeTranscript(brainDir, 'zzz-first', [
      { step_index: 0, type: 'USER_INPUT', created_at: '2026-11-20T02:00:00Z', content: `Work in ${normRepo}/.crucible-runtime/worktrees/auto-res` },
      { step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-11-20T02:01:00Z', model: 'gemini-pro-orchestrator-neon', input_tokens: 10_000, cache_read_tokens: 0, output_tokens: 1_000 },
      { step_index: 2, type: 'PLANNER_RESPONSE', created_at: '2026-11-20T02:04:00Z', model: 'gemini-pro-orchestrator-neon', input_tokens: 5_000, cache_read_tokens: 0, output_tokens: 500 },
    ]);
    const collectedInc = collectWorkspaceConversationUsage({ repoRoot: repo, brainDir, sinceHours: 0, existingEntries: collected1.entries, config });
    expect(collectedInc.entries).toHaveLength(1);
    expect(collectedInc.entries[0]).toMatchObject({ role: 'worker', rework: false, usage: { conversationId: 'zzz-first' } });

    const withDiscard = [
      ...collected1.entries,
      { id: 'd-auto', kind: 'lifecycle' as const, timestamp: '2026-11-20T02:05:00Z', event: 'cancel' as const, slug: 'auto-res', feature: 'auto-res' },
    ];
    writeTranscript(brainDir, 'bbb-after-discard', [
      { step_index: 0, type: 'USER_INPUT', created_at: '2026-11-20T02:06:00Z', content: `Work in ${normRepo}/.crucible-runtime/worktrees/auto-res` },
      { step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-11-20T02:07:00Z', model: 'gemini-pro-orchestrator-neon', input_tokens: 8_000, cache_read_tokens: 0, output_tokens: 800 },
    ]);
    const collectedPostDiscard = collectWorkspaceConversationUsage({ repoRoot: repo, brainDir, sinceHours: 0, existingEntries: withDiscard, config });
    expect(collectedPostDiscard.entries.find((e) => e.usage.conversationId === 'bbb-after-discard')).toMatchObject({ role: 'worker', rework: false });

    // 3. CLI `crucible cost import <id> --role forge-resume`
    writeTranscript(brainDir, 'cli-resume-conv', [
      { step_index: 0, type: 'PLANNER_RESPONSE', created_at: '2026-11-20T03:00:00Z', model: 'gemini-pro-orchestrator-neon', input_tokens: 12_000, cache_read_tokens: 0, output_tokens: 1_200 },
    ]);
    const cliRes = spawnSync(
      process.execPath,
      [path.join(REPO_ROOT, 'dist', 'cli.js'), 'cost', 'import', 'cli-resume-conv', '--repo', repo, '--slug', 'resume-task', '--role', 'run-resume'],
      { encoding: 'utf8', env: { ...process.env, CRUCIBLE_AGY_BRAIN_DIR: brainDir } },
    );
    expect(cliRes.status).toBe(0);
    const importedEntry = readLedgerEntries(repo).find((e) => e.kind === 'usage' && e.usage.conversationId === 'cli-resume-conv');
    expect(importedEntry?.kind === 'usage' && importedEntry.role).toBe('run-resume');
    expect(importedEntry?.kind === 'usage' && importedEntry.rework).toBe(true);
  });
});

describe('Transcript Scan Cache & Preloaded Overview Cost Helpers', () => {
  it('persists mtime/size-validated scan cache, skips unchanged hits, invalidates on append, and handles corrupt/cold caches', async () => {
    const repo = makeTempDir('crucible-scan-cache-repo-');
    const otherRepo = makeTempDir('crucible-scan-cache-other-');
    const brainDir = makeTempDir('crucible-scan-cache-brain-');
    const normRepo = repo.replace(/\\/g, '/');
    const normOther = otherRepo.replace(/\\/g, '/');
    const t0 = new Date(Math.floor((Date.now() - 10_000) / 1000) * 1000);

    const writeFixed = (dir: string, convId: string, rows: Array<Record<string, unknown>>) => {
      writeTranscript(dir, convId, rows);
      const p = path.join(dir, convId, '.system_generated', 'logs', 'transcript.jsonl');
      fs.utimesSync(p, t0, t0);
      return { path: p, size: fs.statSync(p).size, mtimeMs: fs.statSync(p).mtimeMs };
    };

    const matchRows = [
      { step_index: 0, type: 'USER_INPUT', content: `Work in ${normRepo}/.crucible-runtime/worktrees/slug-a` },
      { step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-11-20T10:00:00Z', model: 'gemini-pro-orchestrator-neon', input_tokens: 1_000, cache_read_tokens: 0, output_tokens: 100 },
    ];
    const missRows = [
      { step_index: 0, type: 'USER_INPUT', content: `Work in ${normOther}` },
      { step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-11-20T10:00:00Z', model: 'gemini-pro-orchestrator-neon', input_tokens: 500, cache_read_tokens: 0, output_tokens: 50 },
    ];
    const filteredRows = [
      { step_index: 0, type: 'USER_INPUT', content: `Work in ${normRepo}/.crucible-runtime/worktrees/slug-b` },
      { step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-11-20T10:00:00Z', model: 'gemini-pro-orchestrator-neon', input_tokens: 2_000, cache_read_tokens: 0, output_tokens: 200 },
    ];
    const mMatch = writeFixed(brainDir, 'conv-match', matchRows);
    const mMiss = writeFixed(brainDir, 'conv-miss', missRows);
    const mFiltered = writeFixed(brainDir, 'conv-filtered', filteredRows);

    // 1. Default persistCache omitted keeps disk untouched; persistCache: true writes cache atomically
    const dryRun = collectWorkspaceConversationUsage({ repoRoot: repo, brainDir, existingEntries: [], sinceHours: 24, slugFilter: (c) => c.slug !== 'slug-b' });
    expect(dryRun.scanned).toBe(3);
    expect(dryRun.entries.map((e) => e.usage.conversationId)).toEqual(['conv-match']);
    const cacheFile = path.join(repo, '.crucible-runtime', 'transcript-scan-cache.json');
    expect(fs.existsSync(cacheFile)).toBe(false);

    const warmRun = collectWorkspaceConversationUsage({ repoRoot: repo, brainDir, existingEntries: [], sinceHours: 24, slugFilter: (c) => c.slug !== 'slug-b', persistCache: true });
    expect(warmRun.scanned).toBe(3);
    expect(fs.existsSync(cacheFile)).toBe(true);
    const diskCache = JSON.parse(fs.readFileSync(cacheFile, 'utf8')) as { version: number; entries: Record<string, { matched: boolean; slug: string; maxStep: number; size: number; mtimeMs: number }> };
    expect(diskCache.version).toBe(2);
    expect(diskCache.entries['conv-match']).toMatchObject({ matched: true, slug: 'slug-a', maxStep: 1, size: mMatch.size, mtimeMs: mMatch.mtimeMs });
    expect(diskCache.entries['conv-miss']).toMatchObject({ matched: false, maxStep: -1 });
    expect(diskCache.entries['conv-filtered']).toMatchObject({ matched: true, slug: 'slug-b', maxStep: 1 });

    // 2. Empty existingEntries on warm cache still falls through (cached.maxStep > -1) and imports exact usage
    const warmEmpty = collectWorkspaceConversationUsage({ repoRoot: repo, brainDir, existingEntries: [], sinceHours: 24, slugFilter: (c) => c.slug !== 'slug-b' });
    expect(warmEmpty.entries).toHaveLength(1);
    expect(warmEmpty.totalNewTokens).toBe(1_100);

    // 3. Same-size + same-mtime replacement proves cache hit skips reading unmatched, filtered, and already-imported transcripts
    const overwriteSameSize = (filePath: string, rows: Array<Record<string, unknown>>, targetSize: number) => {
      const firstLine = JSON.stringify(rows[0]);
      const rest = rows.slice(1).map((r) => JSON.stringify(r)).join('\n');
      const base = `${firstLine.slice(0, -2)}${firstLine.slice(-2)}\n${rest}\n`;
      const pad = targetSize - Buffer.byteLength(base, 'utf8');
      expect(pad).toBeGreaterThanOrEqual(0);
      const paddedFirst = `${firstLine.slice(0, -2)}${' '.repeat(pad)}"}\n`;
      fs.writeFileSync(filePath, `${paddedFirst}${rest}\n`, 'utf8');
      expect(fs.statSync(filePath).size).toBe(targetSize);
      fs.utimesSync(filePath, t0, t0);
    };
    overwriteSameSize(mMiss.path, [
      { step_index: 0, type: 'USER_INPUT', content: `Work in ${normRepo}` },
      { step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-11-20T10:00:00Z', model: 'gemini-pro-orchestrator-neon', input_tokens: 900, cache_read_tokens: 0, output_tokens: 90 },
    ], mMiss.size);
    overwriteSameSize(mFiltered.path, matchRows, mFiltered.size);

    const cacheHitRun = collectWorkspaceConversationUsage({ repoRoot: repo, brainDir, existingEntries: warmRun.entries, sinceHours: 24, slugFilter: (c) => c.slug !== 'slug-b' });
    expect(cacheHitRun.scanned).toBe(3);
    expect(cacheHitRun.entries).toHaveLength(0);

    // 4. Cold-memory disk cache load skips reading transcript matching cached size & mtime
    const coldRepo = makeTempDir('crucible-cold-cache-repo-');
    const coldBrain = makeTempDir('crucible-cold-cache-brain-');
    const mCold = writeFixed(coldBrain, 'conv-cold', [
      { step_index: 0, type: 'USER_INPUT', content: `Work in ${coldRepo.replace(/\\/g, '/')}` },
      { step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-11-20T10:00:00Z', model: 'gemini-pro-orchestrator-neon', input_tokens: 3_000, cache_read_tokens: 0, output_tokens: 300 },
    ]);
    fs.mkdirSync(path.join(coldRepo, '.crucible-runtime'), { recursive: true });
    fs.writeFileSync(path.join(coldRepo, '.crucible-runtime', 'transcript-scan-cache.json'), JSON.stringify({
      version: 2,
      entries: { 'conv-cold': { path: normalizeWinPath(mCold.path), mtimeMs: mCold.mtimeMs, size: mCold.size, matched: false, slug: 'consultation', role: 'plan', maxStep: -1 } },
    }));
    const coldHit = collectWorkspaceConversationUsage({ repoRoot: coldRepo, brainDir: coldBrain, existingEntries: [], sinceHours: 24 });
    expect(coldHit.scanned).toBe(1);
    expect(coldHit.entries).toHaveLength(0);

    // 5. Appending a new step invalidates cache and imports delta; unsteppedConvs skips early before caching/classifying
    writeTranscript(brainDir, 'conv-match', [
      ...matchRows,
      { step_index: 2, type: 'PLANNER_RESPONSE', created_at: '2026-11-20T10:05:00Z', model: 'gemini-pro-orchestrator-neon', input_tokens: 400, cache_read_tokens: 0, output_tokens: 40 },
    ]);
    writeTranscript(brainDir, 'conv-unstepped', [
      { step_index: 0, type: 'USER_INPUT', content: `Work in ${normRepo}` },
      { step_index: 1, type: 'PLANNER_RESPONSE', model: 'gemini-pro-orchestrator-neon', input_tokens: 7_000, cache_read_tokens: 0, output_tokens: 700 },
    ]);
    const unsteppedExisting = [
      ...warmRun.entries,
      { id: 'u-unstepped', kind: 'usage' as const, timestamp: '2026-11-20T09:00:00Z', slug: 'slug-a', feature: 'slug-a', role: 'run' as const, provider: 'agy' as const, model: 'gemini-pro-orchestrator-neon', billing: 'subscription' as const, rework: false, usage: { inputTokens: 100, cachedInputTokens: 0, outputTokens: 10, conversationId: 'conv-unstepped' } },
    ];
    const deltaRun = collectWorkspaceConversationUsage({ repoRoot: repo, brainDir, existingEntries: unsteppedExisting, sinceHours: 24, slugFilter: (c) => c.slug !== 'slug-b', persistCache: true });
    expect(deltaRun.scanned).toBe(4);
    expect(deltaRun.entries).toHaveLength(1);
    expect(deltaRun.totalNewTokens).toBe(440);
    const updatedCache = JSON.parse(fs.readFileSync(cacheFile, 'utf8')) as { entries: Record<string, { maxStep: number }> };
    expect(updatedCache.entries['conv-match']?.maxStep).toBe(2);
    expect(updatedCache.entries['conv-unstepped']).toBeUndefined();

    // 6. Corrupt / incompatible disk cache JSON falls back gracefully and is repaired by persistCache: true
    for (const badRaw of ['{corrupt-json', JSON.stringify({ version: 99, entries: {} })]) {
      fs.writeFileSync(cacheFile, badRaw, 'utf8');
      const recovered = collectWorkspaceConversationUsage({ repoRoot: repo, brainDir, existingEntries: [], sinceHours: 24, slugFilter: (c) => c.slug !== 'slug-b', persistCache: true });
      expect(recovered.entries.some((e) => e.usage.conversationId === 'conv-match')).toBe(true);
      expect((JSON.parse(fs.readFileSync(cacheFile, 'utf8')) as { version: number }).version).toBe(2);
    }

    // 7. syncWorkspaceConversationUsage persists transcript-scan-cache.json automatically
    const syncRepo = await initTempGitRepo();
    const syncBrain = makeTempDir('crucible-sync-cache-brain-');
    writeTranscript(syncBrain, 'conv-sync', [
      { step_index: 0, type: 'USER_INPUT', content: `Work in ${syncRepo.repo.replace(/\\/g, '/')}` },
      { step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-11-20T11:00:00Z', model: 'gemini-pro-orchestrator-neon', input_tokens: 1_000, cache_read_tokens: 0, output_tokens: 100 },
    ]);
    const synced = syncWorkspaceConversationUsage({ repoRoot: syncRepo.repo, brainDir: syncBrain, sinceHours: 24, config: syncRepo.config });
    expect(synced.importedCount).toBe(1);
    expect(fs.existsSync(path.join(syncRepo.repo, '.crucible-runtime', 'transcript-scan-cache.json'))).toBe(true);
  });

  it('supports preloaded entries in computeCostReport and formatOverviewCostLineFromTotals', async () => {
    const { repo, config } = await initTempGitRepo();
    expect(computeCostReport(repo, { config }).totals.grossJpy).toBe(0);

    const preloaded = [
      {
        id: 'pre-1',
        kind: 'usage' as const,
        timestamp: '2026-11-20T12:00:00Z',
        slug: 'preloaded-slug',
        feature: 'preloaded-feat',
        role: 'run' as const,
        provider: 'agy' as const,
        model: 'gemini-pro-orchestrator-neon',
        billing: 'subscription' as const,
        rework: false,
        usage: { inputTokens: 100_000, cachedInputTokens: 0, outputTokens: 10_000 },
      },
    ];
    const expected = computeCostReport(repo, { config, entries: preloaded }).totals;
    const line = formatOverviewCostLineFromTotals(expected);
    const slugTotals = computeCostReport(repo, { config, entries: preloaded, slug: 'preloaded-slug' }).totals;
    expect(line).toContain('累計開発コスト');
    expect(line).toContain(`USD ${expected.grossUsd.toFixed(2)}`);
    expect({ grossJpy: slugTotals.grossJpy, reworkRatePct: slugTotals.reworkRatePct }).toEqual({ grossJpy: expected.grossJpy, reworkRatePct: expected.reworkRatePct });
    expect(computeCostReport(repo, { config, entries: preloaded, slug: 'missing-slug' }).totals.grossJpy).toBe(0);
    expect(fs.existsSync(path.join(repo, 'docs/usage.jsonl'))).toBe(false);
  });

  it('auto-imports legacy docs/usage.jsonl without mutation, keeps git history free of runtime artifacts, and supports overview/state/export CLI commands', async () => {
    const { repo, config } = await initTempGitRepo();
    const brainDir = makeTempDir('crucible-degit-brain-');
    const legacyEntry = {
      id: 'leg-1', kind: 'usage', timestamp: '2026-11-22T01:00:00.000Z',
      slug: 'legacy-feat', feature: 'legacy-feat', role: 'run', provider: 'agy',
      model: 'gemini-pro-orchestrator-neon', billing: 'subscription', rework: false,
      usage: { inputTokens: 1000, cachedInputTokens: 0, outputTokens: 100 },
    };
    const legacyRaw = `${JSON.stringify(legacyEntry)}\n`;
    fs.mkdirSync(path.join(repo, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'docs/usage.jsonl'), legacyRaw, 'utf8');
    await runGit(repo, ['add', 'docs/usage.jsonl']);
    await runGit(repo, ['commit', '-m', 'seed legacy usage']);

    // Read + accept + sync import legacy entries into SQLite without modifying legacy docs/usage.jsonl or writing docs/cost-report.md
    expect(readLedgerEntries(repo, config).map((e) => e.id)).toEqual(['leg-1']);
    fs.writeFileSync(path.join(repo, 'specs', 'degit-ok.md'), '# Degit Ok\n- **Feature:** degit-suite\nDeliver.');
    const wt = await startWorktree({ repoRoot: repo, slug: 'degit-ok' });
    fs.writeFileSync(path.join(wt.worktreePath, 'src', 'degit.ts'), 'export const D = 1;\n');
    await runGit(wt.worktreePath, ['add', '.']);
    await runGit(wt.worktreePath, ['commit', '-m', 'feat(degit-ok): add degit']);
    await acceptWorktree({ repoRoot: repo, slug: 'degit-ok', brainDir });

    expect(fs.readFileSync(path.join(repo, 'docs/usage.jsonl'), 'utf8')).toBe(legacyRaw);
    expect(fs.existsSync(path.join(repo, COST_REPORT_REL_PATH))).toBe(false);
    expect(fs.existsSync(path.join(repo, OVERVIEW_FILE_NAME))).toBe(false);
    expect(fs.existsSync(path.join(repo, RUNTIME_COST_REPORT_REL_PATH))).toBe(true);
    expect(fs.existsSync(path.join(repo, RUNTIME_OVERVIEW_REL_PATH))).toBe(true);
    expect(await runGit(repo, ['status', '--short'])).toBe('');

    const committedSinceSeed = (await runGit(repo, ['log', 'HEAD~1..HEAD', '--name-only', '--format=']))
      .split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    for (const forbidden of [OVERVIEW_FILE_NAME, 'docs/usage.jsonl', COST_REPORT_REL_PATH]) {
      expect(committedSinceSeed).not.toContain(forbidden);
    }

    // CLI: overview --json / --write, cost --write, cost export [--out], state rebuild [--from-jsonl]
    const distCli = path.join(REPO_ROOT, 'dist', 'cli.js');
    const ovJsonRes = spawnSync(process.execPath, [distCli, 'overview', '--json', '--repo', repo], { encoding: 'utf8' });
    expect(ovJsonRes.status).toBe(0);
    const ovJson = JSON.parse(ovJsonRes.stdout) as { branch: string; costSummary: { reportPath: string } | null; recentAccepted: Array<{ slug: string }> };
    expect(ovJson.branch).toBe('main');
    expect(ovJson.costSummary?.reportPath).toBe(RUNTIME_COST_REPORT_REL_PATH);
    expect(ovJson.recentAccepted[0]?.slug).toBe('degit-ok');

    const costWriteRes = spawnSync(process.execPath, [distCli, 'cost', '--write', '--repo', repo], { encoding: 'utf8' });
    expect(costWriteRes.status).toBe(0);
    expect(fs.existsSync(path.join(repo, COST_REPORT_REL_PATH))).toBe(false);
    expect(withStateDb(repo, (db) => db.getCache('cost_report_md'))).toContain('Crucible トークン使用量');

    const exportOutPath = path.join(repo, '.crucible-runtime', 'exported.jsonl');
    const exportStdout = spawnSync(process.execPath, [distCli, 'cost', 'export', '--repo', repo], { encoding: 'utf8' });
    expect(exportStdout.status).toBe(0);
    expect(exportStdout.stdout).toContain('"id":"leg-1"');
    const exportFileRes = spawnSync(process.execPath, [distCli, 'cost', 'export', '--out', exportOutPath, '--repo', repo], { encoding: 'utf8' });
    expect(exportFileRes.status).toBe(0);
    expect(fs.readFileSync(exportOutPath, 'utf8')).toBe(exportStdout.stdout);

    // Explicit --from-jsonl rebuild uses only the specified file and stays isolated from legacy docs/usage.jsonl
    const altJsonl = path.join(repo, '.crucible-runtime', 'alt-ledger.jsonl');
    const altEntry = { ...legacyEntry, id: 'alt-only-1', slug: 'alt-slug' };
    fs.writeFileSync(altJsonl, `${JSON.stringify(altEntry)}\n`, 'utf8');
    const rebuildRes = spawnSync(process.execPath, [distCli, 'state', 'rebuild', '--from-jsonl', altJsonl, '--repo', repo], { encoding: 'utf8' });
    expect(rebuildRes.status).toBe(0);
    expect(rebuildRes.stdout).toContain(`Rebuilt state DB: 0 active task(s), 1 ledger entry(s) -> ${STATE_DB_REL_PATH}`);
    expect(readLedgerEntries(repo, config).map((e) => e.id)).toEqual(['alt-only-1']);
    expect(fs.existsSync(path.join(repo, OVERVIEW_FILE_NAME))).toBe(false);

    for (const badArgs of [['cost', 'export', '--out='], ['state', 'rebuild', '--from-jsonl']]) {
      const badRes = spawnSync(process.execPath, [distCli, ...badArgs, '--repo', repo], { encoding: 'utf8' });
      expect(badRes.status).not.toBe(0);
    }
  });
});

describe('Cost Ledger Attribution Fixes', () => {
  it('extracts all Feature header variants (table-driven), inherits task feature across lifecycle, and merges split historical rows', async () => {
    const { repo, config } = await initTempGitRepo();
    const emptyBrain = makeTempDir('crucible-fix-empty-brain-');

    const headerCases: ReadonlyArray<[string, string, string]> = [
      ['h1', '- **Feature:** auth-core', 'auth-core'],
      ['h2', '- **Feature**: `Billing-V2`', 'billing-v2'],
      ['h3', '**Feature:** Core-Harness', 'core-harness'],
      ['h4', '**Feature**: `usage-cost`', 'usage-cost'],
      ['h5', '- Feature: `Search-UI`', 'search-ui'],
      ['h6', 'Feature: Metrics_Bad', 'h6'],
    ];
    for (const [slug, line, expected] of headerCases) {
      fs.writeFileSync(path.join(repo, 'specs', `${slug}.md`), `# ${slug}\n${line}\n`);
      expect(extractSpecFeature(repo, slug, config)).toBe(expected);
    }

    // resolveTaskFeature precedence: explicit spec > latest non-slug entry > slug; isolated for consultation/chat-import
    fs.writeFileSync(path.join(repo, 'specs', 'ord-task.md'), '# Ord\n- **Feature**: `Explicit-Feat`\n');
    const histEntries = [
      { id: 'u1', kind: 'usage' as const, timestamp: '2026-11-20T01:00:00Z', slug: 'ord-task', feature: 'old-feat', role: 'run' as const, provider: 'agy' as const, model: 'gemini-pro-orchestrator-neon', billing: 'subscription' as const, rework: false, usage: { inputTokens: 100, cachedInputTokens: 0, outputTokens: 10 } },
      { id: 'u2', kind: 'usage' as const, timestamp: '2026-11-20T02:00:00Z', slug: 'no-spec', feature: 'older-feat', role: 'run' as const, provider: 'agy' as const, model: 'gemini-pro-orchestrator-neon', billing: 'subscription' as const, rework: false, usage: { inputTokens: 100, cachedInputTokens: 0, outputTokens: 10 } },
      { id: 'u3', kind: 'usage' as const, timestamp: '2026-11-20T03:00:00Z', slug: 'no-spec', feature: 'newer-feat', role: 'run-fix' as const, provider: 'agy' as const, model: 'gemini-pro-orchestrator-neon', billing: 'subscription' as const, rework: true, usage: { inputTokens: 100, cachedInputTokens: 0, outputTokens: 10 } },
      { id: 'u4', kind: 'usage' as const, timestamp: '2026-11-20T04:00:00Z', slug: 'no-spec', feature: 'no-spec', role: 'worker' as const, provider: 'agy' as const, model: 'gemini-pro-orchestrator-neon', billing: 'subscription' as const, rework: false, usage: { inputTokens: 100, cachedInputTokens: 0, outputTokens: 10 } },
      { id: 'u5', kind: 'usage' as const, timestamp: '2026-11-20T05:00:00Z', slug: 'consultation', feature: 'other-feat', role: 'plan' as const, provider: 'agy' as const, model: 'gemini-pro-orchestrator-neon', billing: 'subscription' as const, rework: false, usage: { inputTokens: 100, cachedInputTokens: 0, outputTokens: 10 } },
    ];
    expect(resolveTaskFeature(repo, 'ord-task', histEntries, config)).toBe('explicit-feat');
    expect(resolveTaskFeature(repo, 'no-spec', histEntries, config)).toBe('newer-feat');
    expect(resolveTaskFeature(repo, 'unknown-slug', histEntries, config)).toBe('unknown-slug');
    expect(resolveTaskFeature(repo, 'consultation', histEntries, config)).toBe('consultation');
    expect(resolveTaskFeature(repo, 'chat-import', histEntries, config)).toBe('chat-import');

    // acceptWorktree, discardWorktree, and backfillLifecycleFromGit inherit feature without spec Feature header
    fs.writeFileSync(path.join(repo, 'specs', 'wt-acc.md'), '# Wt Acc\n');
    const wtAcc = await startWorktree({ repoRoot: repo, slug: 'wt-acc' });
    fs.writeFileSync(path.join(wtAcc.worktreePath, 'src', 'acc.ts'), 'export const ACC = 1;\n');
    await runGit(wtAcc.worktreePath, ['add', '.']);
    await runGit(wtAcc.worktreePath, ['commit', '-m', 'add acc']);
    recordUsageEntry(repo, { slug: 'wt-acc', feature: 'wt-suite', role: 'run', provider: 'agy', model: 'gemini-pro-orchestrator-neon', usage: { inputTokens: 1_000, cachedInputTokens: 0, outputTokens: 100 } }, config);
    await acceptWorktree({ repoRoot: repo, slug: 'wt-acc', brainDir: emptyBrain });
    expect(readLedgerEntries(repo, config).find((e) => e.kind === 'lifecycle' && e.event === 'merge' && e.slug === 'wt-acc')?.feature).toBe('wt-suite');

    fs.writeFileSync(path.join(repo, 'specs', 'wt-disc.md'), '# Wt Disc\n');
    await startWorktree({ repoRoot: repo, slug: 'wt-disc' });
    recordUsageEntry(repo, { slug: 'wt-disc', feature: 'disc-suite', role: 'run', provider: 'agy', model: 'gemini-pro-orchestrator-neon', usage: { inputTokens: 1_000, cachedInputTokens: 0, outputTokens: 100 } }, config);
    await discardWorktree({ repoRoot: repo, slug: 'wt-disc', reason: 'Retry', brainDir: emptyBrain });
    expect(readLedgerEntries(repo, config).find((e) => e.kind === 'lifecycle' && e.event === 'cancel' && e.slug === 'wt-disc')?.feature).toBe('disc-suite');

    // Historical split rows (same slug logged under both explicit feature & slug fallback) merge into one Feature ROI row
    const splitEntries = [
      { id: 's1', kind: 'usage' as const, timestamp: '2026-11-20T06:00:00Z', slug: 'split-slug', feature: 'merged-feat', role: 'run' as const, provider: 'agy' as const, model: 'gemini-pro-orchestrator-neon', billing: 'subscription' as const, rework: false, usage: { inputTokens: 100_000, cachedInputTokens: 0, outputTokens: 10_000 } },
      { id: 's2', kind: 'usage' as const, timestamp: '2026-11-20T06:01:00Z', slug: 'split-slug', feature: 'split-slug', role: 'run-fix' as const, provider: 'agy' as const, model: 'gemini-pro-orchestrator-neon', billing: 'subscription' as const, rework: true, usage: { inputTokens: 100_000, cachedInputTokens: 0, outputTokens: 10_000 } },
      { id: 's3', kind: 'lifecycle' as const, timestamp: '2026-11-20T06:02:00Z', event: 'merge' as const, slug: 'split-slug', feature: 'split-slug', deliveredLines: 10 },
    ];
    const mergedReport = computeCostReport(repo, { config, entries: splitEntries });
    expect(mergedReport.featureRows).toHaveLength(1);
    expect(mergedReport.featureRows[0]).toMatchObject({ feature: 'merged-feat', slugs: ['split-slug'], status: 'ACCEPTED', forgeRuns: 1, fixRuns: 1, deliveredLines: 10 });
    expect(computeCostReport(repo, { config, entries: splitEntries, feature: 'merged-feat' }).featureRows).toHaveLength(1);
    expect(computeCostReport(repo, { config, entries: splitEntries, feature: 'split-slug' }).featureRows).toHaveLength(0);
  });

  it('eliminates unknown model leakage across transcript read, workspace sync, and manual import', async () => {
    const { repo, config } = await initTempGitRepo();
    const brainDir = makeTempDir('crucible-nomodel-brain-');
    const normRepo = repo.replace(/\\/g, '/');

    fs.writeFileSync(path.join(repo, 'specs', 'hinted-task.md'), '# Hinted\n- **Feature**: `hinted-feat`\n- **Model**: `gemini-4-carbon-high`\n');

    // 1. readAgyTranscriptUsage infers observed model from steps <= minStepIndex when new steps omit model
    writeTranscript(brainDir, 'conv-step-infer', [
      { step_index: 0, type: 'PLANNER_RESPONSE', model: 'gemini-4-argon', input_tokens: 500, cache_read_tokens: 0, output_tokens: 50 },
      { step_index: 1, type: 'PLANNER_RESPONSE', model: 'unknown', input_tokens: 1_000, cache_read_tokens: 0, output_tokens: 100 },
    ]);
    const inferred = readAgyTranscriptUsage('conv-step-infer', { brainDir, minStepIndex: 0 });
    expect(inferred?.modelBreakdown).toEqual([{ model: 'gemini-4-argon', inputTokens: 1_000, cachedInputTokens: 0, outputTokens: 100 }]);

    // 2. collectWorkspaceConversationUsage: (a) earlier-step model, (b) surgeon spec Model hint, (c) consultation config fallback
    writeTranscript(brainDir, 'conv-sync-earlier', [
      { step_index: 0, type: 'USER_INPUT', content: `Work in ${normRepo}/.crucible-runtime/worktrees/hinted-task` },
      { step_index: 1, type: 'PLANNER_RESPONSE', model: 'gemini-flash-worker-agy', input_tokens: 100, cache_read_tokens: 0, output_tokens: 10 },
      { step_index: 2, type: 'PLANNER_RESPONSE', created_at: '2026-11-21T01:00:00Z', input_tokens: 2_000, cache_read_tokens: 0, output_tokens: 200 },
    ]);
    writeTranscript(brainDir, 'conv-sync-spec-hint', [
      { step_index: 0, type: 'USER_INPUT', content: `Work in ${normRepo}/.crucible-runtime/worktrees/hinted-task` },
      { step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-11-21T02:00:00Z', input_tokens: 3_000, cache_read_tokens: 0, output_tokens: 300 },
    ]);
    writeTranscript(brainDir, 'conv-sync-consult', [
      { step_index: 0, type: 'USER_INPUT', content: `Review ${normRepo}/overview.md` },
      { step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-11-21T03:00:00Z', model: 'unknown', input_tokens: 4_000, cache_read_tokens: 0, output_tokens: 400 },
    ]);

    const collected = collectWorkspaceConversationUsage({ repoRoot: repo, brainDir, sinceHours: 0, config });
    const byConv = new Map(collected.entries.map((e) => [e.usage.conversationId, e]));
    expect(byConv.get('conv-sync-earlier')?.model).toBe('gemini-flash-worker-agy');
    expect(byConv.get('conv-sync-spec-hint')?.model).toBe('gemini-4-carbon-high');
    expect(byConv.get('conv-sync-consult')?.model).toBe(config.worker.model);
    for (const e of collected.entries) {
      expect(e.model).not.toBe('unknown');
      expect(e.usage.modelBreakdown?.some((b) => b.model === 'unknown')).toBe(false);
    }

    // 3. importConversationUsage (surgeon spec hint + chat config fallback + child without model)
    writeTranscript(brainDir, 'imp-child', [
      { step_index: 0, type: 'PLANNER_RESPONSE', input_tokens: 500, cache_read_tokens: 0, output_tokens: 50 },
    ]);
    writeTranscript(brainDir, 'imp-surgeon', [
      { step_index: 0, type: 'PLANNER_RESPONSE', created_at: '2026-11-21T04:00:00Z', input_tokens: 1_500, cache_read_tokens: 0, output_tokens: 150, tool_calls: [{ name: 'invoke_subagent', args: {} }] },
      { step_index: 1, type: 'GENERIC', content: 'Created the following subagent:\n{\n  "conversationId": "imp-child"\n}' },
    ]);
    const impSurgeon = importConversationUsage({ repoRoot: repo, conversationId: 'imp-surgeon', slug: 'hinted-task', role: 'worker', brainDir, config });
    expect(impSurgeon.entry?.model).toBe('gemini-4-carbon-high');
    expect(impSurgeon.entry?.usage.modelBreakdown?.map((b) => b.model)).toEqual(['gemini-4-carbon-high']);

    writeTranscript(brainDir, 'imp-chat', [
      { step_index: 0, type: 'PLANNER_RESPONSE', created_at: '2026-11-21T05:00:00Z', input_tokens: 1_000, cache_read_tokens: 0, output_tokens: 100 },
    ]);
    const impChat = importConversationUsage({ repoRoot: repo, conversationId: 'imp-chat', slug: 'hinted-task', role: 'chat', brainDir, config });
    expect(impChat.entry?.model).toBe(config.worker.model);

    const report = computeCostReport(repo, { config, entries: [...collected.entries, impSurgeon.entry!, impChat.entry!] });
    expect(report.modelRows.some((m) => m.model === 'unknown')).toBe(false);

    // Without config/surgeon model, transcript default falls back to gemini-pro-orchestrator-neon-xhigh
    writeTranscript(brainDir, 'conv-no-cfg-fallback', [
      { step_index: 0, type: 'USER_INPUT', content: `Review ${normRepo}/overview.md` },
      { step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-11-21T06:00:00Z', model: 'unknown', input_tokens: 1_000, cache_read_tokens: 0, output_tokens: 100 },
    ]);
    const noCfgCollected = collectWorkspaceConversationUsage({
      repoRoot: repo,
      brainDir,
      sinceHours: 0,
      config: { ...config, worker: { ...config.worker, model: 'unknown' } },
      existingEntries: collected.entries,
    });
    expect(noCfgCollected.entries.find((e) => e.usage.conversationId === 'conv-no-cfg-fallback')?.model).toBe('gemini-pro-orchestrator-neon-xhigh');
  });

  it('attributes discarded worktree and backfilled discard costs to changedFiles/artifacts rather than Unclassified', async () => {
    const { repo, config } = await initTempGitRepo();
    const emptyBrain = makeTempDir('crucible-disc-empty-brain-');
    const rules = loadConfig(REPO_ROOT).cost!.artifacts!;
    const cfg: CrucibleConfig = { ...config, cost: { usdToJpy: 160, artifacts: rules } };
    fs.writeFileSync(path.join(repo, 'crucible.config.json'), JSON.stringify(cfg, null, 2));
    await runGit(repo, ['add', 'crucible.config.json']);
    await runGit(repo, ['commit', '-m', 'configure artifacts']);

    // 1. discardWorktree captures committed + dirty/untracked non-governance changedFiles and excludes governance paths
    fs.writeFileSync(path.join(repo, 'specs', 'disc-live.md'), '# Disc Live\n- **Feature**: `disc-live-feat`\n');
    await runGit(repo, ['add', 'specs/disc-live.md']);
    await runGit(repo, ['commit', '-m', 'add disc-live spec']);
    const wt = await startWorktree({ repoRoot: repo, slug: 'disc-live' });
    fs.writeFileSync(path.join(wt.worktreePath, 'src', 'usage-cost.ts'), 'export const X = 1;\n');
    fs.writeFileSync(path.join(wt.worktreePath, 'specs', 'disc-live.md'), '# Disc Live\n- **Feature**: `disc-live-feat`\nUpdated.\n');
    await runGit(wt.worktreePath, ['add', '.']);
    await runGit(wt.worktreePath, ['commit', '-m', 'wip usage-cost']);
    fs.mkdirSync(path.join(wt.worktreePath, 'src', 'runners'), { recursive: true });
    fs.writeFileSync(path.join(wt.worktreePath, 'src', 'runners', 'dirty-r.ts'), 'export const R = 1;\n');

    recordUsageEntry(repo, { slug: 'disc-live', role: 'run', provider: 'agy', model: 'gemini-pro-orchestrator-neon', usage: { inputTokens: 100_000, cachedInputTokens: 0, outputTokens: 10_000 } }, cfg);
    await discardWorktree({ repoRoot: repo, slug: 'disc-live', reason: 'Wrong path', brainDir: emptyBrain });

    const discEntry = readLedgerEntries(repo, cfg).find((e) => e.kind === 'lifecycle' && e.event === 'cancel' && e.slug === 'disc-live');
    expect(discEntry?.kind === 'lifecycle' && discEntry.changedFiles).toEqual(['src/runners/dirty-r.ts', 'src/usage-cost.ts']);
    expect(discEntry?.kind === 'lifecycle' && discEntry.artifacts).toEqual(['cost-ledger', 'runners']);

    const liveReport = computeCostReport(repo, { config: cfg, slug: 'disc-live' });
    expect(liveReport.artifactRows.map((r) => r.artifact).sort()).toEqual(['cost-ledger', 'runners']);
    expect(liveReport.artifactRows.some((r) => r.artifact === 'unclassified')).toBe(false);

    // 2. backfillLifecycleFromGit parses ## Discarded Diff Summary (including renames & governance exclusion) + inherits feature
    fs.mkdirSync(path.join(repo, 'docs', 'discards'), { recursive: true });
    fs.writeFileSync(
      path.join(repo, 'docs', 'discards', '20261121-0100-disc-backfill.md'),
      [
        '# Discard Post-Mortem: disc-backfill',
        '- **Date (UTC):** 2026-11-21T01:00:00.000Z',
        '- **Reason:** Legacy discard',
        '',
        '## Discarded Diff Summary',
        '```text',
        ' src/{old-cost.ts => usage-cost.ts} | 10 +++++-----',
        ' specs/disc-backfill.md              |  3 +++',
        ' 2 files changed, 8 insertions(+), 5 deletions(-)',
        '```',
        '',
        '## Next Attempt Guardrail',
        '- Retry cleanly.',
      ].join('\n'),
    );
    const synUsage = [
      { id: 'bf-u1', kind: 'usage' as const, timestamp: '2026-11-21T00:30:00.000Z', slug: 'disc-backfill', feature: 'bf-feat', role: 'run' as const, provider: 'agy' as const, model: 'gemini-pro-orchestrator-neon', billing: 'subscription' as const, rework: false, usage: { inputTokens: 100_000, cachedInputTokens: 0, outputTokens: 10_000 } },
    ];
    const backfilled = backfillLifecycleFromGit(repo, synUsage, cfg);
    expect(backfilled).toHaveLength(1);
    expect(backfilled[0]).toMatchObject({ event: 'cancel', slug: 'disc-backfill', feature: 'bf-feat', changedFiles: ['src/usage-cost.ts'], artifacts: ['cost-ledger'] });

    const bfReport = computeCostReport(repo, { config: cfg, entries: synUsage });
    expect(bfReport.artifactRows.map((r) => r.artifact)).toEqual(['cost-ledger']);

    // 3. Re-classifies changedFiles against current rules even if stored artifacts were stale
    const customRules = [{ id: 'custom-cost', label: 'Custom Cost', globs: ['src/usage-cost.ts'] }];
    const reclassEntries = [
      ...synUsage,
      { id: 'bf-d1', kind: 'lifecycle' as const, timestamp: '2026-11-21T01:00:00.000Z', event: 'cancel' as const, slug: 'disc-backfill', feature: 'bf-feat', changedFiles: ['src/usage-cost.ts'], artifacts: ['stale-art'] },
    ];
    const reclassReport = computeCostReport(repo, { config: { ...cfg, cost: { usdToJpy: 160, artifacts: customRules } }, entries: reclassEntries });
    expect(reclassReport.artifactRows.map((r) => r.artifact)).toEqual(['custom-cost']);
  });

  it('keeps writeLedgerAndReport append-only, preserves no-op without usage, and keeps concurrent usage on accept/cancel', async () => {
    const { repo, config } = await initTempGitRepo();
    const emptyBrain = makeTempDir('crucible-append-empty-brain-');

    // 1. writeLedgerAndReport is a no-op when neither DB nor incoming entries have usage
    const lifecycleOnly = { id: 'lc-only', kind: 'lifecycle' as const, timestamp: '2026-11-22T00:00:00Z', event: 'cancel' as const, slug: 'noop-task', feature: 'noop-feat', reason: 'none' };
    writeLedgerAndReport(repo, [lifecycleOnly], config);
    expect(fs.existsSync(path.join(repo, '.crucible-runtime', 'crucible.db'))).toBe(false);
    expect(fs.existsSync(path.join(repo, RUNTIME_COST_REPORT_REL_PATH))).toBe(false);

    // 2. Concurrent recordUsageEntry between readLedgerEntries and writeLedgerAndReport is preserved
    const baseUsage = recordUsageEntry(repo, { slug: 'append-task', role: 'run', provider: 'agy', model: 'gemini-pro-orchestrator-neon', usage: { inputTokens: 1_000, cachedInputTokens: 0, outputTokens: 100 } }, config);
    const snapshotBefore = readLedgerEntries(repo, config);
    const concurrentUsage = recordUsageEntry(repo, { slug: 'other-task', role: 'plan', provider: 'codex', model: 'gpt-6.2-sol', usage: { inputTokens: 2_000, cachedInputTokens: 0, outputTokens: 200 } }, config);
    const newLifecycle = { id: 'lc-new', kind: 'lifecycle' as const, timestamp: '2026-11-22T01:00:00Z', event: 'merge' as const, slug: 'append-task', feature: 'append-task', deliveredLines: 5 };
    writeLedgerAndReport(repo, [...snapshotBefore, newLifecycle], config);
    const afterIds = new Set(readLedgerEntries(repo, config).map((e) => e.id));
    expect(afterIds).toEqual(new Set([baseUsage.id, concurrentUsage.id, newLifecycle.id]));

    // 3. acceptWorktree and discardWorktree preserve concurrent recordUsageEntry entries recorded before finalization
    fs.writeFileSync(path.join(repo, 'specs', 'conc-acc.md'), '# Conc Acc\n');
    fs.writeFileSync(path.join(repo, 'specs', 'conc-disc.md'), '# Conc Disc\n');
    await runGit(repo, ['add', 'specs/conc-acc.md', 'specs/conc-disc.md']);
    await runGit(repo, ['commit', '-m', 'add concurrent specs']);

    const wtAcc = await startWorktree({ repoRoot: repo, slug: 'conc-acc' });
    fs.writeFileSync(path.join(wtAcc.worktreePath, 'src', 'conc-acc.ts'), 'export const C = 1;\n');
    await runGit(wtAcc.worktreePath, ['add', '.']);
    await runGit(wtAcc.worktreePath, ['commit', '-m', 'feat(conc-acc)']);
    const preAccConcurrent = recordUsageEntry(repo, { slug: 'conc-acc', role: 'worker', provider: 'agy', model: 'gemini-pro-orchestrator-neon', usage: { inputTokens: 500, cachedInputTokens: 0, outputTokens: 50 } }, config);
    await acceptWorktree({ repoRoot: repo, slug: 'conc-acc', brainDir: emptyBrain });
    const postAccEntries = readLedgerEntries(repo, config);
    expect(postAccEntries.some((e) => e.id === preAccConcurrent.id)).toBe(true);
    expect(postAccEntries.some((e) => e.kind === 'lifecycle' && e.event === 'merge' && e.slug === 'conc-acc')).toBe(true);

    await startWorktree({ repoRoot: repo, slug: 'conc-disc' });
    const preDiscConcurrent = recordUsageEntry(repo, { slug: 'conc-disc', role: 'worker', provider: 'agy', model: 'gemini-pro-orchestrator-neon', usage: { inputTokens: 400, cachedInputTokens: 0, outputTokens: 40 } }, config);
    await discardWorktree({ repoRoot: repo, slug: 'conc-disc', reason: 'Concurrent test', brainDir: emptyBrain });
    const postDiscEntries = readLedgerEntries(repo, config);
    expect(postDiscEntries.some((e) => e.id === preDiscConcurrent.id)).toBe(true);
    expect(postDiscEntries.some((e) => e.id === 'conc-acc')).toBe(false);
    expect(postDiscEntries.some((e) => e.id === concurrentUsage.id)).toBe(true);
    expect(postDiscEntries.some((e) => e.kind === 'lifecycle' && e.event === 'cancel' && e.slug === 'conc-disc')).toBe(true);
  });

  it('guards historical transcripts against current version mis-stamping', () => {
    const repo = makeTempDir('crucible-ver-guard-repo-');
    const brainDir = makeTempDir('crucible-ver-guard-brain-');
    const normRepo = repo.replace(/\\/g, '/');
    const meta = resolveCrucibleRuntimeMeta();
    const curVer = meta.crucibleVersion ?? '0.2.44';
    const curSha = meta.crucibleSha;

    const tFloor = Date.parse('2026-12-01T12:00:00.000Z');
    const mkUsage = (id: string, ts: string, ver: string) => ({
      id, kind: 'usage' as const, timestamp: ts, slug: 'hist-slug', feature: 'hist', role: 'run' as const,
      provider: 'agy' as const, model: 'gemini-pro-orchestrator-neon', billing: 'subscription' as const, rework: false,
      usage: { inputTokens: 100, cachedInputTokens: 0, outputTokens: 10 }, crucibleVersion: ver,
    });
    const mkTranscript = (convId: string, createdAt?: string) => writeTranscript(brainDir, convId, [
      { step_index: 0, type: 'USER_INPUT', content: `Work in ${normRepo}` },
      { step_index: 1, type: 'PLANNER_RESPONSE', ...(createdAt ? { created_at: createdAt } : {}), model: 'gemini-pro-orchestrator-neon', input_tokens: 1_000, cache_read_tokens: 0, output_tokens: 100 },
    ]);

    mkTranscript('conv-before-floor', '2026-12-01T11:58:00.000Z'); // < tFloor - 60s
    mkTranscript('conv-within-grace', '2026-12-01T11:59:30.000Z'); // within 60s window
    mkTranscript('conv-before-other', '2026-12-01T11:59:40.000Z'); // <= otherVersionMaxMs (11:59:50)
    mkTranscript('conv-no-ts'); // uses stat.mtimeMs (now > tFloor)

    // 1. Default auto-stamp respects versionFloorMs - 60_000 and otherVersionMaxMs
    const existing = [mkUsage('u-old', '2026-12-01T11:59:50.000Z', '0.1.0-prev')];
    const autoCollected = collectWorkspaceConversationUsage({
      repoRoot: repo, brainDir, existingEntries: existing, sinceHours: 0, versionFloorMs: tFloor,
    });
    const byId = new Map(autoCollected.entries.map((e) => [e.usage.conversationId!, e]));
    expect(byId.get('conv-before-floor')?.crucibleVersion).toBeUndefined();
    expect(byId.get('conv-before-floor')?.crucibleSha).toBeUndefined();
    expect(byId.get('conv-before-other')?.crucibleVersion).toBeUndefined();
    expect(byId.get('conv-before-other')?.crucibleSha).toBeUndefined();
    expect(byId.get('conv-no-ts')?.crucibleVersion).toBe(curVer);
    expect(byId.get('conv-no-ts')?.crucibleSha).toBe(curSha);

    // Without otherVersionMaxMs blocking 11:59:30, the 60s grace window allows stamping
    const graceCollected = collectWorkspaceConversationUsage({
      repoRoot: repo, brainDir, existingEntries: [], sinceHours: 0, versionFloorMs: tFloor,
    });
    expect(graceCollected.entries.find((e) => e.usage.conversationId === 'conv-within-grace')?.crucibleVersion).toBe(curVer);

    // 2. currentVersionMinMs earlier than versionFloorMs lowers effectiveFloorMs via Math.min
    const earlierCurCollected = collectWorkspaceConversationUsage({
      repoRoot: repo, brainDir,
      existingEntries: [mkUsage('u-cur-early', '2026-12-01T11:50:00.000Z', curVer)],
      sinceHours: 0, versionFloorMs: tFloor,
    });
    expect(earlierCurCollected.entries.find((e) => e.usage.conversationId === 'conv-before-floor')?.crucibleVersion).toBe(curVer);

    // 3. Explicit crucibleVersion/crucibleSha overrides bypass historical boundary guard
    const overrideCollected = collectWorkspaceConversationUsage({
      repoRoot: repo, brainDir, existingEntries: existing, sinceHours: 0, versionFloorMs: tFloor,
      crucibleVersion: '0.9.9', crucibleSha: 'deadbee',
    });
    for (const e of overrideCollected.entries) {
      expect(e.crucibleVersion).toBe('0.9.9');
      expect(e.crucibleSha).toBe('deadbee');
    }
  });

  it('classifies Method A surgeons via dominant tool-path slug majority', () => {
    const repo = makeTempDir('crucible-dom-slug-repo-');
    const brainDir = makeTempDir('crucible-dom-slug-brain-');
    const normRepo = repo.replace(/\\/g, '/');
    const wtPath = (slug: string, file: string) => `${normRepo}/.crucible-runtime/worktrees/${slug}/${file}`;

    const cases: Array<{
      id: string;
      rows: Array<Record<string, unknown>>;
      expectedSlug: string;
      expectedRole: 'worker' | 'plan';
    }> = [
      {
        id: 'conv-overview-noise-single-tool',
        rows: [
          { step_index: 0, type: 'USER_INPUT', content: `Read ${normRepo}/overview.md mentioning ${wtPath('other-a', 'x.ts')} and ${wtPath('other-b', 'y.ts')}. Work in ${wtPath('slug-main', 'src/a.ts')}` },
          { step_index: 1, type: 'PLANNER_RESPONSE', model: 'gemini-pro-orchestrator-neon', input_tokens: 1_000, cache_read_tokens: 0, output_tokens: 100, tool_calls: [
            { name: 'read_file', args: { file_path: wtPath('slug-main', 'src/a.ts') } },
          ] },
        ],
        expectedSlug: 'slug-main',
        expectedRole: 'worker',
      },
      {
        id: 'conv-dominant-8-vs-1',
        rows: [
          { step_index: 0, type: 'USER_INPUT', content: `Implement ${wtPath('slug-dominant', 'specs/s.md')}` },
          { step_index: 1, type: 'PLANNER_RESPONSE', model: 'gemini-pro-orchestrator-neon', input_tokens: 1_000, cache_read_tokens: 0, output_tokens: 100, tool_calls: [
            { name: 'read_file', args: { Path: wtPath('slug-dominant', 'src/1.ts') } },
            { name: 'read_file', args: { path: wtPath('slug-dominant', 'src/2.ts') } },
            { name: 'read_file', args: { file_path: wtPath('slug-dominant', 'src/3.ts') } },
            { name: 'run_command', args: { cwd: wtPath('slug-dominant', '') } },
            { name: 'edit_file', args: { TargetFile: wtPath('slug-dominant', 'src/4.ts') } },
            { name: 'edit_file', args: { Path: wtPath('slug-dominant', 'src/5.ts') } },
            { name: 'read_file', args: { AbsolutePath: wtPath('slug-dominant', 'src/6.ts') } },
            { name: 'find_by_name', args: { SearchPath: wtPath('slug-dominant', 'tests') } },
            { name: 'read_file', args: { Path: wtPath('slug-other', 'src/ref.ts') } },
          ] },
        ],
        expectedSlug: 'slug-dominant',
        expectedRole: 'worker',
      },
      {
        id: 'conv-split-50-50',
        rows: [
          { step_index: 0, type: 'USER_INPUT', content: `Compare ${wtPath('slug-a', '')} and ${wtPath('slug-b', '')}` },
          { step_index: 1, type: 'PLANNER_RESPONSE', model: 'gemini-pro-orchestrator-neon', input_tokens: 1_000, cache_read_tokens: 0, output_tokens: 100, tool_calls: [
            { name: 'read_file', args: { Path: wtPath('slug-a', 'src/1.ts') } },
            { name: 'read_file', args: { Path: wtPath('slug-a', 'src/2.ts') } },
            { name: 'read_file', args: { Path: wtPath('slug-b', 'src/1.ts') } },
            { name: 'read_file', args: { Path: wtPath('slug-b', 'src/2.ts') } },
          ] },
        ],
        expectedSlug: 'consultation',
        expectedRole: 'plan',
      },
      {
        id: 'conv-subagent-guard',
        rows: [
          { step_index: 0, type: 'USER_INPUT', content: `Orchestrate ${wtPath('slug-main', '')}` },
          { step_index: 1, type: 'PLANNER_RESPONSE', model: 'gemini-pro-orchestrator-neon', input_tokens: 1_000, cache_read_tokens: 0, output_tokens: 100, tool_calls: [
            { name: 'read_file', args: { Path: wtPath('slug-main', 'src/a.ts') } },
            { name: 'invoke_subagent', args: { Prompt: 'Do work' } },
          ] },
        ],
        expectedSlug: 'consultation',
        expectedRole: 'plan',
      },
      {
        id: 'conv-partner-guard',
        rows: [
          { step_index: 0, type: 'USER_INPUT', content: `You are the Crucible Consultation Room partner. Check ${wtPath('slug-main', '')}` },
          { step_index: 1, type: 'PLANNER_RESPONSE', model: 'gemini-pro-orchestrator-neon', input_tokens: 1_000, cache_read_tokens: 0, output_tokens: 100, tool_calls: [
            { name: 'read_file', args: { Path: wtPath('slug-main', 'src/a.ts') } },
          ] },
        ],
        expectedSlug: 'consultation',
        expectedRole: 'plan',
      },
      {
        id: 'conv-zero-tool-single-prompt',
        rows: [
          { step_index: 0, type: 'USER_INPUT', content: `Work in ${wtPath('slug-prompt-only', 'src/a.ts')}` },
          { step_index: 1, type: 'PLANNER_RESPONSE', model: 'gemini-pro-orchestrator-neon', input_tokens: 1_000, cache_read_tokens: 0, output_tokens: 100, tool_calls: [
            { name: 'read_file', args: { Path: `${normRepo}/README.md` } },
          ] },
        ],
        expectedSlug: 'slug-prompt-only',
        expectedRole: 'worker',
      },
    ];

    for (const c of cases) writeTranscript(brainDir, c.id, c.rows);
    const collected = collectWorkspaceConversationUsage({ repoRoot: repo, brainDir, sinceHours: 0 });
    expect(collected.entries).toHaveLength(cases.length);
    for (const c of cases) {
      const entry = collected.entries.find((e) => e.usage.conversationId === c.id);
      expect(entry).toMatchObject({ slug: c.expectedSlug, role: c.expectedRole });
    }
  });

  it('splits EXEC vs CONSULT metrics across CostReport, Markdown, and CLI summary with exact reconciliation', () => {
    const repo = makeTempDir('crucible-exec-consult-repo-');
    const entries = [
      {
        id: 'ec-1', kind: 'usage' as const, timestamp: '2026-12-01T01:00:00Z',
        slug: 'task-exec-1', feature: 'feat-a', role: 'worker' as const, provider: 'agy' as const,
        model: 'gemini-pro-orchestrator-neon', billing: 'subscription' as const, rework: false,
        usage: { inputTokens: 100_000, cachedInputTokens: 200_000, outputTokens: 10_000, reportedCostUsd: 1.0 },
        crucibleVersion: '0.2.44', crucibleSha: 'abc1234',
      },
      {
        id: 'ec-2', kind: 'usage' as const, timestamp: '2026-12-01T02:00:00Z',
        slug: 'task-exec-1', feature: 'feat-a', role: 'review' as const, provider: 'codex' as const,
        model: 'gpt-6.2-sol', billing: 'subscription' as const, rework: false,
        usage: { inputTokens: 50_000, cachedInputTokens: 0, outputTokens: 5_000, reportedCostUsd: 0.5 },
        crucibleVersion: '0.2.44', crucibleSha: 'abc1234',
      },
      {
        id: 'ec-3', kind: 'usage' as const, timestamp: '2026-12-01T03:00:00Z',
        slug: 'consultation', feature: 'consultation', role: 'plan' as const, provider: 'agy' as const,
        model: 'gemini-pro-orchestrator-neon', billing: 'subscription' as const, rework: false,
        usage: { inputTokens: 400_000, cachedInputTokens: 0, outputTokens: 20_000, reportedCostUsd: 2.0 },
        crucibleVersion: '0.2.44', crucibleSha: 'abc1234',
      },
      {
        id: 'ec-4', kind: 'usage' as const, timestamp: '2026-12-01T04:00:00Z',
        slug: 'triage-1', feature: 'triage', role: 'quick' as const, provider: 'agy' as const,
        model: 'gemini-flash-worker-agy', billing: 'subscription' as const, rework: false,
        usage: { inputTokens: 80_000, cachedInputTokens: 0, outputTokens: 2_000, reportedCostUsd: 0.25 },
        crucibleVersion: '0.2.44', crucibleSha: 'def5678',
      },
      {
        id: 'ec-lc-1', kind: 'lifecycle' as const, timestamp: '2026-12-01T05:00:00Z',
        event: 'merge' as const, slug: 'task-exec-1', feature: 'feat-a', deliveredLines: 100,
        crucibleVersion: '0.2.44', crucibleSha: 'def5678',
      },
    ];

    const report = computeCostReport(repo, { entries, usdToJpy: 160 });
    expect(report.totals.execJpy).toBeCloseTo(1.5 * 160, 6);
    expect(report.totals.consultJpy).toBeCloseTo(2.25 * 160, 6);
    expect(report.totals.execJpy + report.totals.consultJpy).toBeCloseTo(report.totals.grossJpy, 6);
    expect(report.totals.execTokens).toBe(365_000);
    expect(report.totals.consultTokens).toBe(502_000);
    expect(report.totals.execTokens + report.totals.consultTokens).toBe(
      report.totals.inputTokens + report.totals.cachedInputTokens + report.totals.cacheCreationTokens + report.totals.outputTokens,
    );

    expect(report.versionRows).toHaveLength(1);
    const vr = report.versionRows[0]!;
    expect(vr).toMatchObject({
      version: '0.2.44', latestSha: 'def5678', runs: 4, execRuns: 2, consultRuns: 2, acceptedTasks: 1,
      execTokens: 365_000, consultTokens: 502_000, totalTokens: 867_000, deliveredLines: 100,
    });
    expect(vr.execRuns + vr.consultRuns).toBe(vr.runs);
    expect(vr.execJpy).toBeCloseTo(240, 6);
    expect(vr.consultJpy).toBeCloseTo(360, 6);
    expect(vr.execJpy + vr.consultJpy).toBeCloseTo(vr.grossJpy, 6);
    expect(vr.execAvgJpyPerTask).toBeCloseTo(240, 6);
    expect(vr.execTokensPerLine).toBeCloseTo(3650, 6);

    const md = renderCostReportMarkdown(report);
    expect(md).not.toContain('$');
    expect(md).toContain('実装/検証 (EXEC) ¥240 / 相談/整理 (CONSULT) ¥360');
    expect(md).toContain('| Version | Latest SHA | 実行数 (EXEC/CONSULT) | 完了タスク | EXEC (円) | EXEC 円/タスク | CONSULT (円) | 総コスト (円) | 納品行 | EXEC Tok/行 | 手戻り率 | Cache Hit Rate |');
    expect(md).toContain('| `0.2.44` | `def5678` | 4 (2/2) | 1 | ¥240 | ¥240 | ¥360 | ¥600 | 100 | 3650 |');

    const cliSummary = renderCostCliSummary(report);
    expect(cliSummary).toContain('exec=¥240 consult=¥360');
    expect(cliSummary).toContain('Version 0.2.44 (def5678): ¥600 (exec=¥240 consult=¥360) runs=4 accepted=1 lines=100');
  });

  it('formats durations, sanitizes verify step telemetry, computes timed-only burn pace, and renders Markdown/CLI', async () => {
    const durationCases: Array<[number | null | undefined, string]> = [
      [null, '-'], [undefined, '-'], [Number.NaN, '-'], [Number.POSITIVE_INFINITY, '-'], [Number.NEGATIVE_INFINITY, '-'],
      [-5, '-'], [0, '0s'], [0.4, '0s'],
      [250, '250ms'], [999, '999ms'], [1000, '1s'], [42_000, '42s'],
      [120_000, '2m'], [195_000, '3m 15s'], [3_600_000, '1h'], [4_320_000, '1h 12m'],
    ];
    for (const [input, expected] of durationCases) {
      expect(formatDurationCompact(input)).toBe(expected);
    }

    const repo = makeTempDir('crucible-duration-ledger-');
    const cfg = structuredClone(DEFAULT_CONFIG);
    cfg.cost = {
      ...cfg.cost,
      artifacts: [
        { id: 'core', label: 'Core', globs: ['src/core/**'] },
        { id: 'ui', label: 'UI', globs: ['src/ui/**'] },
      ],
    };
    // Sanitize on recordUsageEntry & readLedgerEntries (including corrupt legacy JSONL)
    const recorded = recordUsageEntry(repo, {
      slug: 't-valid', feature: 'dur-feat', role: 'run', provider: 'agy', model: 'gemini-pro-orchestrator-neon',
      usage: { inputTokens: 60_000, cachedInputTokens: 0, outputTokens: 30_000, reportedCostUsd: 1.0 },
      durationMs: 120_000.4,
      verifySteps: [
        { step: 'build', durationMs: 3000.4, passed: true },
        { step: 'test', durationMs: 7000, passed: false },
        { step: '  ', durationMs: 100, passed: true },
        { step: 'bad-neg', durationMs: -1, passed: true },
      ],
      timestamp: '2026-12-01T01:00:00Z',
    }, cfg);
    expect(recorded.durationMs).toBe(120_000);
    expect(recorded.verifyDurationMs).toBe(10_000);
    expect(recorded.verifySteps).toEqual([
      { step: 'build', durationMs: 3000, passed: true },
      { step: 'test', durationMs: 7000, passed: false },
    ]);

    const rawLedgerPath = path.join(repo, 'docs', 'usage.jsonl');
    fs.mkdirSync(path.dirname(rawLedgerPath), { recursive: true });
    fs.writeFileSync(rawLedgerPath, [
      JSON.stringify({
        id: 'corrupt-1', kind: 'usage', timestamp: '2026-12-01T02:00:00Z', slug: 't-corrupt', feature: 'dur-feat',
        role: 'worker', provider: 'agy', model: 'gemini-pro-orchestrator-neon', billing: 'subscription', rework: false,
        usage: { inputTokens: 1000, cachedInputTokens: 0, outputTokens: 500 },
        durationMs: -50, verifyDurationMs: 'bad', verifySteps: [{ step: 'lint', durationMs: -10, passed: true }, { step: 'ok', durationMs: 400, passed: true }],
      }),
      JSON.stringify({
        id: 'legacy-1', kind: 'usage', timestamp: '2026-12-01T03:00:00Z', slug: 't-legacy', feature: 'dur-feat',
        role: 'worker', provider: 'agy', model: 'gemini-pro-orchestrator-neon', billing: 'subscription', rework: false,
        usage: { inputTokens: 500_000, cachedInputTokens: 0, outputTokens: 50_000, reportedCostUsd: 5.0 },
      }),
    ].join('\n') + '\n');
    const jsonlRepo = makeTempDir('crucible-duration-jsonl-');
    fs.mkdirSync(path.join(jsonlRepo, 'docs'), { recursive: true });
    fs.copyFileSync(rawLedgerPath, path.join(jsonlRepo, 'docs', 'usage.jsonl'));
    const parsedEntries = readLedgerEntries(jsonlRepo);
    const corruptParsed = parsedEntries.find((e) => e.id === 'corrupt-1');
    expect(corruptParsed?.kind === 'usage' ? corruptParsed.durationMs : 'x').toBeUndefined();
    expect(corruptParsed?.kind === 'usage' ? corruptParsed.verifyDurationMs : 'x').toBeUndefined();
    expect(corruptParsed?.kind === 'usage' ? corruptParsed.verifySteps : []).toEqual([{ step: 'ok', durationMs: 400, passed: true }]);
    expect(parsedEntries.find((e) => e.id === 'legacy-1')).toBeDefined();

    // Mixed timed + untimed anti-skew, multi-model proportional + zero-token split, and artifact share scaling
    const entries = [
      {
        id: 'm-timed-multi', kind: 'usage' as const, timestamp: '2026-12-01T01:00:00Z',
        slug: 'task-a', feature: 'feat-x', role: 'run' as const, provider: 'agy' as const,
        model: 'gemini-pro-orchestrator-neon', billing: 'subscription' as const, rework: false,
        usage: {
          inputTokens: 90_000, cachedInputTokens: 0, outputTokens: 10_000, reportedCostUsd: 1.0,
          modelBreakdown: [
            { model: 'model-fast', inputTokens: 75_000, cachedInputTokens: 0, outputTokens: 0, reportedCostUsd: 0.6 },
            { model: 'model-slow', inputTokens: 25_000, cachedInputTokens: 0, outputTokens: 0, reportedCostUsd: 0.4 },
          ],
        },
        durationMs: 120_000, // 2 min
        verifyDurationMs: 12_000,
        verifySteps: [
          { step: 'typecheck', durationMs: 4_000, passed: true },
          { step: 'test', durationMs: 8_000, passed: false },
        ],
        artifacts: ['core', 'ui'],
      },
      {
        id: 'm-timed-zero-tok', kind: 'usage' as const, timestamp: '2026-12-01T02:00:00Z',
        slug: 'task-b', feature: 'feat-x', role: 'run-fix' as const, provider: 'agy' as const,
        model: 'model-zero', billing: 'subscription' as const, rework: true,
        usage: {
          inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, reportedCostUsd: 0,
          modelBreakdown: [
            { model: 'model-z1', inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 },
            { model: 'model-z2', inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 },
          ],
        },
        durationMs: 60_000, // 1 min -> 30s each
        verifySteps: [
          { step: 'test', durationMs: 6_000, passed: true },
          { step: 'build', durationMs: 4_000, passed: true },
        ],
        artifacts: ['core'],
      },
      {
        id: 'm-untimed-huge', kind: 'usage' as const, timestamp: '2026-12-01T03:00:00Z',
        slug: 'task-c', feature: 'feat-x', role: 'run' as const, provider: 'agy' as const,
        model: 'model-fast', billing: 'subscription' as const, rework: false,
        usage: { inputTokens: 9_000_000, cachedInputTokens: 0, outputTokens: 1_000_000, reportedCostUsd: 50.0 },
        artifacts: ['core'],
      },
    ];

    const rep = computeCostReport(repo, { config: cfg, entries, usdToJpy: 100 });
    // Timed totals: m-timed-multi (120s, 100k tok, ¥100) + m-timed-zero-tok (60s, 0 tok, ¥0) = 180s = 3 min
    expect(rep.totals.totalDurationMs).toBe(180_000);
    expect(rep.totals.verifyDurationMs).toBe(22_000);
    expect(rep.totals.timedRuns).toBe(2);
    expect(rep.totals.tokensPerMin).toBeCloseTo(100_000 / 3, 4);
    expect(rep.totals.jpyPerMin).toBeCloseTo(100 / 3, 4);

    // Role breakdown: surgeon group includes forge (120s) + forge-fix (60s) + untimed forge -> avgDurationMs = 90s, pace ignores untimed!
    const forgeRole = rep.roleBreakdown.find((r) => r.role === 'worker')!;
    expect(forgeRole).toMatchObject({ runs: 3, durationMs: 180_000, avgDurationMs: 90_000 });
    expect(forgeRole.tokensPerMin).toBeCloseTo(100_000 / 3, 4);
    expect(forgeRole.jpyPerMin).toBeCloseTo(100 / 3, 4);

    // Model proportional & zero-token equal split
    expect(rep.modelRows.find((m) => m.model === 'model-fast')?.durationMs).toBeCloseTo(90_000, 4);
    expect(rep.modelRows.find((m) => m.model === 'model-slow')?.durationMs).toBeCloseTo(30_000, 4);
    expect(rep.modelRows.find((m) => m.model === 'model-z1')?.durationMs).toBeCloseTo(30_000, 4);
    expect(rep.modelRows.find((m) => m.model === 'model-z2')?.durationMs).toBeCloseTo(30_000, 4);

    // Verify step breakdown sorted by totalDurationMs desc, step asc
    expect(rep.verifyStepBreakdown.map((s) => s.step)).toEqual(['test', 'build', 'typecheck']);
    expect(rep.verifyStepBreakdown[0]).toMatchObject({ step: 'test', runs: 2, failures: 1, totalDurationMs: 14_000, avgDurationMs: 7_000, maxDurationMs: 8_000 });
    expect(rep.verifyStepBreakdown[0]!.sharePct).toBeCloseTo((14_000 / 22_000) * 100, 4);

    // Artifact matchedShare scaling (task-a has core+ui -> 0.5 share for ui)
    const uiRep = computeCostReport(repo, { config: cfg, entries, usdToJpy: 100, artifact: 'ui' });
    expect(uiRep.totals.totalDurationMs).toBeCloseTo(60_000, 4);
    expect(uiRep.totals.verifyDurationMs).toBeCloseTo(6_000, 4);
    expect(uiRep.totals.tokensPerMin).toBeCloseTo(50_000, 4);
    expect(uiRep.verifyStepBreakdown.find((s) => s.step === 'test')?.totalDurationMs).toBeCloseTo(4_000, 4);

    // Markdown & CLI rendering (populated + empty/untimed)
    const md = renderCostReportMarkdown(rep);
    expect(md).not.toContain('$');
    expect(md).toContain('**所要時間 (AI / Verify)**: AI 3m / Verify 22s (計測済 2回)');
    expect(md).toContain('## 8. Verify ステップ別 所要時間');
    expect(md).toContain('| `test` | 2 | 1 | 14s | 7s | 8s |');
    const cli = renderCostCliSummary(rep);
    expect(cli).toContain('Duration: AI 3m / Verify 22s | Pace: 33,333 tok/min, ¥33.3/min');
    expect(cli).toContain('Verify Steps: test=14s (63.6%, 2x, 1fail)');

    const emptyRep = computeCostReport(repo, { config: cfg, entries: [entries[2]!], usdToJpy: 100 });
    expect(emptyRep.totals.tokensPerMin).toBeNull();
    expect(emptyRep.totals.jpyPerMin).toBeNull();
    expect(emptyRep.roleBreakdown[0]?.avgDurationMs).toBeNull();
    expect(emptyRep.verifyStepBreakdown).toEqual([]);
    const emptyMd = renderCostReportMarkdown(emptyRep);
    expect(emptyMd).not.toContain('$');
    expect(emptyMd).toContain('**所要時間 (AI / Verify)**: AI - / Verify - (計測済 0回)');
    expect(emptyMd).toContain('**消費ペース (Tok/分・円/分)**: - / -');
    expect(emptyMd).toContain('| - | 0 | 0 | - | - | - | 0.0% |');
    expect(renderCostCliSummary(emptyRep)).toContain('Duration: AI - / Verify - | Pace: - tok/min, -/min');
  });

  it('distinguishes unmeasured, AI-only, and measured 0ms durations and patches usage entries via updateUsageEntry', () => {
    const repo = makeTempDir('crucible-duration-distinction-');
    const cfg = structuredClone(DEFAULT_CONFIG);

    // 1. Empty report -> all duration cells use '-'
    const zeroEntryRep = computeCostReport(repo, { config: cfg, entries: [], usdToJpy: 100 });
    const zeroMd = renderCostReportMarkdown(zeroEntryRep);
    expect(zeroMd).toContain('| - | LOGGED | - | 0 | ¥0 | ¥0 | ¥0 (0.0%) | - | - | - | 0/0/0/0/0/0 | - / - | - | - |');
    expect(zeroMd).toContain('| - | 0 | ¥0 | 0.0% | - | - | - | - |');
    expect(zeroMd).toContain('| - | 0 | 0 | 0 | 0 | 0 | ¥0 | - | - | - | - | - | - |');
    expect(zeroMd).toContain('| - | 0 | 0 | - | - | - | 0.0% |');

    // 2. AI measured (466s = 7m 46s), Verify unmeasured -> '7m 46s / -'
    const aiOnlyRep = computeCostReport(repo, {
      config: cfg,
      usdToJpy: 100,
      entries: [{
        id: 'ai-only-1', kind: 'usage', timestamp: '2026-12-01T01:00:00Z', slug: 's-ai', feature: 'feat-ai',
        role: 'run', provider: 'agy', model: 'm-ai', billing: 'subscription', rework: false,
        usage: { inputTokens: 1000, cachedInputTokens: 0, outputTokens: 500, reportedCostUsd: 0.5 },
        durationMs: 466_000,
      }],
    });
    expect(aiOnlyRep.totals.timedRuns).toBe(1);
    expect(aiOnlyRep.totals.verifyTimedRuns).toBe(0);
    const aiOnlyMd = renderCostReportMarkdown(aiOnlyRep);
    expect(aiOnlyMd).toContain('AI 7m 46s / Verify - (計測済 1回)');
    expect(aiOnlyMd).toContain('| `feat-ai` |');
    expect(aiOnlyMd).toContain('| 7m 46s / - |');
    expect(renderCostCliSummary(aiOnlyRep)).toContain('Duration: AI 7m 46s / Verify -');

    // 3. Explicitly measured 0ms durations -> '0s / 0s' with pace still '-'
    const zeroMsRep = computeCostReport(repo, {
      config: cfg,
      usdToJpy: 100,
      entries: [{
        id: 'zero-ms-1', kind: 'usage', timestamp: '2026-12-01T02:00:00Z', slug: 's-zero', feature: 'feat-zero',
        role: 'run', provider: 'agy', model: 'm-zero', billing: 'subscription', rework: false,
        usage: { inputTokens: 1000, cachedInputTokens: 0, outputTokens: 500, reportedCostUsd: 0.5 },
        durationMs: 0, verifyDurationMs: 0,
      }],
    });
    expect(zeroMsRep.totals.timedRuns).toBe(1);
    expect(zeroMsRep.totals.verifyTimedRuns).toBe(1);
    expect(zeroMsRep.totals.tokensPerMin).toBeNull();
    expect(zeroMsRep.totals.jpyPerMin).toBeNull();
    const zeroMsMd = renderCostReportMarkdown(zeroMsRep);
    expect(zeroMsMd).toContain('AI 0s / Verify 0s (計測済 1回)');
    expect(zeroMsMd).toContain('| 0s / 0s | - | - |');
    expect(renderCostCliSummary(zeroMsRep)).toContain('Duration: AI 0s / Verify 0s | Pace: - tok/min, -/min');

    // 4. updateUsageEntry patches verify telemetry + exitReason in-place, preserves skipped: true, and refreshes runtime cost-report.md
    const created = recordUsageEntry(repo, {
      slug: 'patch-task', feature: 'patch-feat', role: 'run', provider: 'agy', model: 'gemini-pro-orchestrator-neon',
      usage: { inputTokens: 2000, cachedInputTokens: 0, outputTokens: 500, reportedCostUsd: 0.25 },
      durationMs: 12_000, artifacts: ['core'], complexity: 'simple',
    }, cfg);
    const patched = updateUsageEntry(repo, created.id, {
      verifySteps: [
        { step: 'typecheck', durationMs: 3_500, passed: true },
        { step: 'e2e', durationMs: 0, passed: true, skipped: true },
      ],
      exitReason: 'completed',
    }, cfg);
    expect(patched).not.toBeNull();
    expect(patched?.id).toBe(created.id);
    expect(patched?.durationMs).toBe(12_000);
    expect(patched?.verifyDurationMs).toBe(3_500);
    expect(patched?.verifySteps).toEqual([
      { step: 'typecheck', durationMs: 3_500, passed: true },
      { step: 'e2e', durationMs: 0, passed: true, skipped: true },
    ]);
    expect(patched?.exitReason).toBe('completed');
    expect(patched?.artifacts).toEqual(['core']);
    expect(patched?.complexity).toBe('simple');
    const allUsage = readLedgerEntries(repo).filter((e) => e.kind === 'usage');
    expect(allUsage).toHaveLength(1);
    const runtimeMd = fs.readFileSync(path.join(repo, RUNTIME_COST_REPORT_REL_PATH), 'utf8');
    expect(runtimeMd).toContain('AI 12s / Verify 3s');

    // Nonexistent or lifecycle entry ID returns null
    expect(updateUsageEntry(repo, 'missing-entry-id', { exitReason: 'crash' }, cfg)).toBeNull();
    withStateDb(repo, (db) => {
      db.insertLedgerEntries([{
        id: 'lc-1', kind: 'lifecycle', timestamp: '2026-12-01T03:00:00Z', event: 'merge', slug: 'patch-task', feature: 'patch-feat',
      }]);
    });
    expect(updateUsageEntry(repo, 'lc-1', { exitReason: 'completed' }, cfg)).toBeNull();
  });

  it('attaches verifyDurationMs and verifySteps on forge verify runs and omits them on pre-verify failure', async () => {
    const { repo, config } = await initTempGitRepo();
    const spec = '# Verify Telemetry\n- **Feature:** v-tel\nImplement widget.';

    // 1. Verify fail then forge-fix pass -> both ledger entries get verifyDurationMs & verifySteps
    fs.writeFileSync(path.join(repo, 'specs', 'v-pass.md'), spec);
    let attempt = 0;
    await runForgeTask({
      repoRoot: repo,
      slug: 'v-pass',
      config,
      surgeonFn: async (req) => {
        attempt += 1;
        fs.writeFileSync(path.join(req.worktreePath, 'src', 'widget.ts'), attempt === 1 ? 'export const widget = () => 0;\n' : 'export function widget(): number { return 42; }\n');
        return { summary: `Attempt ${attempt}`, filesTouched: ['src/widget.ts'], conversationId: 'v-pass-conv', usage: { inputTokens: 10_000, cachedInputTokens: 0, outputTokens: 1_000 } };
      },
    });
    const passEntries = readLedgerEntries(repo).filter((e): e is Extract<typeof e, { kind: 'usage' }> => e.kind === 'usage' && e.slug === 'v-pass');
    expect(passEntries).toHaveLength(2);
    for (const e of passEntries) {
      expect(typeof e.verifyDurationMs).toBe('number');
      expect(e.verifyDurationMs).toBeGreaterThanOrEqual(0);
      expect(e.verifySteps?.length).toBeGreaterThan(0);
      expect(e.verifySteps!.reduce((s, st) => s + st.durationMs, 0)).toBe(e.verifyDurationMs);
    }
    expect(passEntries[0]!.exitReason).toBe('verify_failed');
    expect(passEntries[0]!.verifySteps!.some((s) => !s.passed)).toBe(true);
    expect(passEntries[1]!.exitReason).toBe('completed');
    expect(passEntries[1]!.verifySteps!.every((s) => s.passed)).toBe(true);

    // 2. Pre-verify crash with usage -> omits verifyDurationMs & verifySteps
    fs.writeFileSync(path.join(repo, 'specs', 'v-crash.md'), spec);
    await expect(runForgeTask({
      repoRoot: repo,
      slug: 'v-crash',
      config,
      surgeonFn: async () => {
        const err = Object.assign(new Error('surgeon boom'), { usage: { inputTokens: 5_000, cachedInputTokens: 0, outputTokens: 500 } });
        throw err;
      },
    })).rejects.toThrow('surgeon boom');
    const crashEntry = readLedgerEntries(repo).find((e): e is Extract<typeof e, { kind: 'usage' }> => e.kind === 'usage' && e.slug === 'v-crash');
    expect(crashEntry?.exitReason).toBe('crash');
    expect(crashEntry?.verifyDurationMs).toBeUndefined();
    expect(crashEntry?.verifySteps).toBeUndefined();
  });
});
