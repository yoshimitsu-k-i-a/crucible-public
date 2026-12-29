import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { positionalArgs, runCli, VALUE_FLAGS } from '../../../src/cli.js';
import { DEFAULT_CONFIG } from '../../../src/config.js';
import {
  auditKnowledgeStore,
  deprecateKnowledgeCard,
  listKnowledgeCards,
  saveKnowledgeCard,
} from '../../../src/intelligence/knowledge/knowledge-store.js';
import { loadOntologyCatalog, removeOntologyPlaybookEntry, resolveOntologyForPaths, upsertOntologyEntries } from '../../../src/governance/ontology/ontology-catalog.js';
import { withStateDb } from '../../../src/infrastructure/database/state-db.js';
import { buildOverviewData, updateTaskOverview } from '../../../src/infrastructure/database/state-snapshot.js';
import type { CrucibleConfig, TrialRecord } from '../../../src/types.js';
import { readLedgerEntries } from '../../../src/observability/cost/usage-cost.js';
import { acceptWorktree, CHAT_SESSION_ENV_VAR, revertWorktree, startWorktree } from '../../../src/execution/worktree/worktree.js';
import { cleanupTempDirs, createCachedGitRepoFactory } from '../../helpers/git-repo-fixture.js';

const tempDirs: string[] = [];
const mkTempDir = (prefix = 'crucible-revert-'): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  cleanupTempDirs(tempDirs);
});

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-c', 'core.autocrlf=false', ...args], {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();

function writeFiles(root: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
}

function buildRevertDefaultConfig(extraConfig?: Partial<CrucibleConfig>): CrucibleConfig {
  return {
    ...structuredClone(DEFAULT_CONFIG),
    maxProductionLines: 0,
    verifyCommands: [{ name: 'test', command: 'node -e "process.exit(0)"' }],
    ...extraConfig,
  };
}

const revertRepoFactory = createCachedGitRepoFactory({
  prefix: 'crucible-revert-',
  userName: 'Test User',
  userEmail: 'test@example.com',
  populate: (root) => {
    const config = buildRevertDefaultConfig();
    writeFiles(root, {
      '.gitignore': '.crucible-runtime/\nnode_modules/\n',
      'crucible.config.json': `${JSON.stringify(config, null, 2)}\n`,
      'src/core.ts': 'export const coreValue = 1;\n',
    });
  },
});

afterAll(() => {
  revertRepoFactory.dispose();
});

async function initRepo(extraConfig?: Partial<CrucibleConfig>, extraFiles?: Record<string, string>): Promise<{ root: string; config: CrucibleConfig }> {
  const root = await revertRepoFactory.cloneRepo({ linkNodeModules: false });
  tempDirs.push(root);
  const config = buildRevertDefaultConfig(extraConfig);
  const hasExtraConfig = extraConfig !== undefined && Object.keys(extraConfig).length > 0;
  const hasExtraFiles = extraFiles !== undefined && Object.keys(extraFiles).length > 0;
  if (hasExtraConfig || hasExtraFiles) {
    writeFiles(root, {
      ...(hasExtraConfig ? { 'crucible.config.json': `${JSON.stringify(config, null, 2)}\n` } : {}),
      ...(extraFiles ?? {}),
    });
    git(root, 'add', '.');
    git(root, 'commit', '-m', 'setup');
  }
  return { root, config };
}

function makePassedTrial(repoRoot: string, slug: string, baseCommitSha: string, candidateCommitSha: string): TrialRecord {
  const now = new Date().toISOString();
  return {
    schemaVersion: 'crucible-task-review-v1',
    slug,
    specPath: `specs/${slug}.md`,
    baseRef: 'main',
    baseCommitSha,
    candidateCommitSha,
    mergedCommitSha: null,
    mode: 'audit',
    roundCount: 1,
    deterministicPassed: true,
    overallRecommendation: 'APPROVE',
    canMerge: true,
    postMergeRegression: true,
    pendingEvaluators: ['codex'],
    evaluatorResults: [{
      evaluatorId: 'antigravity',
      label: 'Gemini',
      provider: 'agy',
      model: 'gemini-pro-orchestrator-carbon-high',
      effort: 'high',
      required: true,
      quotaExempt: false,
      status: 'COMPLETED',
      durationMs: 10,
      observedModel: null,
      quotaReason: null,
      errorMessage: null,
      blackbox: null,
      audit: { recommendation: 'APPROVE', conceptualIntegrityScore: 9, summary: 'Looks solid.', discardRationale: null, findings: [] },
    }],
    createdAt: now,
    updatedAt: now,
  };
}

describe('deprecateKnowledgeCard & removeOntologyPlaybookEntry', () => {
  it('deprecates cards with missing anchors and handles missing/deprecated/malformed/symlinked cases', async () => {
    const { root } = await initRepo({}, { 'src/added.ts': 'export const added = 1;\n' });
    saveKnowledgeCard({
      repoRoot: root,
      id: 'auto-feat',
      title: 'Auto Feat',
      kind: 'decision',
      tags: ['auto', 'feat'],
      anchors: ['src/added.ts'],
      body: 'Added temporary module.',
    });
    fs.unlinkSync(path.join(root, 'src', 'added.ts'));

    const res = deprecateKnowledgeCard({ repoRoot: root, id: 'auto-feat', updatedAt: '2026-01-01T00:00:00.000Z' });
    expect(res.deprecated).toBe(true);
    expect(res.relPath).toBe('docs/knowledge/auto-feat.md');
    expect(res.card?.status).toBe('deprecated');
    expect(res.card?.tags).toContain('reverted');
    expect(res.card?.anchors).toEqual(['src/added.ts']);
    expect(auditKnowledgeStore({ repoRoot: root, strict: true }).passed).toBe(true);

    expect(deprecateKnowledgeCard({ repoRoot: root, id: 'auto-feat' }).deprecated).toBe(false);
    expect(deprecateKnowledgeCard({ repoRoot: root, id: 'does-not-exist' }).deprecated).toBe(false);

    writeFiles(root, { 'docs/knowledge/broken.md': 'not valid card markdown\n' });
    expect(deprecateKnowledgeCard({ repoRoot: root, id: 'broken' }).deprecated).toBe(false);

    const outsideDir = mkTempDir('outside-');
    fs.writeFileSync(path.join(outsideDir, 'linked.md'), '# Secret\n', 'utf8');
    fs.symlinkSync(outsideDir, path.join(root, 'docs', 'escaped'), process.platform === 'win32' ? 'junction' : 'dir');
    expect(() => deprecateKnowledgeCard({ repoRoot: root, id: 'linked', knowledgeDir: 'docs/escaped' })).toThrow(/symlink/i);
  });

  it('removes ontology playbook entries cleanly preserving EOL, surrounding sections, and safety', async () => {
    const { root } = await initRepo();
    const ontPath = path.join(root, 'docs', 'ontology', 'core.md');
    const crlfDoc = [
      '# Ontology: Core',
      '',
      '- **Status:** active',
      '- **AppliesTo:** src/**',
      '',
      '## Playbook',
      '',
      '- [WORKED] `task-a` | Worked once',
      '- [DEAD_END] `task-a` | Failed later',
      '- [WORKED] `task-b` | Keep me',
      '',
      '## Notes',
      '',
      'Preserved footer.',
      '',
    ].join('\r\n');
    fs.mkdirSync(path.dirname(ontPath), { recursive: true });
    fs.writeFileSync(ontPath, crlfDoc, 'utf8');

    const rmWorked = removeOntologyPlaybookEntry({ repoRoot: root, domainId: 'core', ref: 'task-a', kind: 'WORKED' });
    expect(rmWorked).toEqual({ filePath: 'docs/ontology/core.md', removed: 1, changed: true });
    const afterFirst = fs.readFileSync(ontPath, 'utf8');
    expect(afterFirst).toContain('\r\n');
    expect(afterFirst).not.toContain('[WORKED] `task-a`');
    expect(afterFirst).toContain('[DEAD_END] `task-a`');
    expect(afterFirst).toContain('[WORKED] `task-b`');
    expect(afterFirst).toContain('Preserved footer.');

    upsertOntologyEntries({ repoRoot: root, domainId: 'core', playbook: [{ kind: 'WORKED', ref: 'task-a', summary: 'Again' }] });
    const rmBoth = removeOntologyPlaybookEntry({ repoRoot: root, domainId: 'core', ref: 'task-a' });
    expect(rmBoth).toEqual({ filePath: 'docs/ontology/core.md', removed: 2, changed: true });
    expect(removeOntologyPlaybookEntry({ repoRoot: root, domainId: 'core', ref: 'task-a' })).toEqual({
      filePath: 'docs/ontology/core.md',
      removed: 0,
      changed: false,
    });

    expect(() => removeOntologyPlaybookEntry({ repoRoot: root, domainId: 'core', ref: '   ' })).toThrow();
    expect(() => removeOntologyPlaybookEntry({ repoRoot: root, domainId: 'core', ref: 'task-b', kind: 'BAD' as 'WORKED' })).toThrow();

    const outsideOntDir = mkTempDir('outside-ont-');
    fs.writeFileSync(path.join(outsideOntDir, 'evil.md'), crlfDoc, 'utf8');
    fs.symlinkSync(outsideOntDir, path.join(root, 'docs', 'ont-escaped'), process.platform === 'win32' ? 'junction' : 'dir');
    expect(() => removeOntologyPlaybookEntry({ repoRoot: root, domainId: 'evil', ref: 'task-b', config: { dir: 'docs/ont-escaped' } })).toThrow(/symlink/i);
  });
});

describe('revertWorktree end-to-end semantic withdrawal & overview', () => {
  it('reverts accepted commit atomically, withdraws all semantic artifacts, and supports re-accept', async () => {
    const { root, config } = await initRepo(undefined, {
      'specs/feat-a.md': [
        '# Feature A',
        '',
        '- **Feature:** core',
        '- **Subsystem:** core',
        '',
        '## Problem & Motivation',
        'Add feature A cleanly.',
        '',
        '## Target Scope',
        '- `src/core.ts`',
        '- `src/added.ts`',
        '',
      ].join('\n'),
      'metrics.json': '{"score": 95}\n',
      'docs/ontology/core.md': [
        '# Ontology: Core',
        '',
        '- **Status:** active',
        '- **AppliesTo:** src/**',
        '',
        '## Playbook',
        '',
      ].join('\n'),
    });

    saveKnowledgeCard({
      repoRoot: root,
      id: 'existing-core-rule',
      title: 'Existing Core Rule',
      kind: 'convention',
      anchors: ['src/core.ts'],
      body: 'Keep core deterministic.',
    });
    git(root, 'add', '.');
    git(root, 'commit', '-m', 'seed knowledge and goal');
    const baseSha = git(root, 'rev-parse', 'HEAD');

    const wt = await startWorktree({ repoRoot: root, slug: 'feat-a' });
    writeFiles(wt.worktreePath, {
      'src/core.ts': 'export const coreValue = 2;\n',
      'src/added.ts': 'export const addedValue = 42;\n',
    });
    git(wt.worktreePath, 'add', '.');
    git(wt.worktreePath, 'commit', '-m', 'implement feat-a');
    const candSha = git(wt.worktreePath, 'rev-parse', 'HEAD');

    const trial = makePassedTrial(root, 'feat-a', baseSha, candSha);
    writeFiles(root, { 'docs/trials/feat-a.json': `${JSON.stringify(trial, null, 2)}\n` });
    updateTaskOverview(root, 'feat-a', { phase: 'REVIEW_PASSED', headSha: candSha, verifiedSha: candSha, verifyPassed: true, verifyAttempts: 2, note: 'reworked twice' });

    withStateDb(root, (db) => {
      db.insertLedgerEntries([{
        id: 'u-1',
        kind: 'usage',
        timestamp: new Date().toISOString(),
        slug: 'feat-a',
        feature: 'core',
        role: 'worker',
        provider: 'agy',
        model: 'gemini-pro-orchestrator-neon-xhigh',
        billing: 'subscription',
        rework: false,
        usage: { inputTokens: 100, cachedInputTokens: 0, cacheCreationTokens: 0, outputTokens: 50 },
      }]);
    });

    const acc = await acceptWorktree({ repoRoot: root, slug: 'feat-a' });
    // acceptWorktree no longer creates auto-* cards, refreshes overlapping anchors, or appends [WORKED] ontology entries
    expect(fs.existsSync(path.join(root, 'docs', 'knowledge', 'auto-feat-a.md'))).toBe(false);
    expect(new Map(listKnowledgeCards({ repoRoot: root }).map((c) => [c.card.id, c.freshness])).get('existing-core-rule')).toBe('stale');
    expect(loadOntologyCatalog({ repoRoot: root }).find((d) => d.id === 'core')!.playbook).toEqual([]);
    expect(fs.existsSync(path.join(root, '.crucible-runtime', 'verify-evidence', 'feat-a.json'))).toBe(true);
    expect(buildOverviewData(root).recentAccepted.some((r) => r.slug === 'feat-a')).toBe(true);

    // Seed legacy auto-feat-a.md, a v2-anchored card, and a legacy [WORKED] ontology entry to verify revert withdrawal
    saveKnowledgeCard({
      repoRoot: root,
      id: 'auto-feat-a',
      title: 'Legacy Auto Feat A',
      kind: 'decision',
      tags: ['auto', 'feat-a'],
      anchors: ['src/added.ts'],
      body: 'Legacy auto card for feat-a.',
    });
    saveKnowledgeCard({
      repoRoot: root,
      id: 'v2-core-note',
      title: 'V2 Core Note',
      kind: 'convention',
      anchors: ['src/core.ts'],
      body: 'Anchored at v2 coreValue.',
    });
    upsertOntologyEntries({
      repoRoot: root,
      domainId: 'core',
      playbook: [{ kind: 'WORKED', ref: 'feat-a', summary: 'Legacy worked entry' }],
    });
    git(root, 'add', 'docs/knowledge/auto-feat-a.md', 'docs/knowledge/v2-core-note.md', 'docs/ontology/core.md');
    git(root, 'commit', '-m', 'seed legacy auto card and worked entry');

    // Ensure untracked spec draft and evidence exist before revert
    writeFiles(root, {
      'specs/other-draft.md': '# Untracked Draft\n',
    });

    const rev = await revertWorktree({ repoRoot: root, slug: 'feat-a', reason: 'Broke downstream invariant', saveKnowledge: true });
    expect(rev.revertedCommitSha).toBe(acc.mergedCommitSha);
    expect(rev.knowledgeCardPath).toBe('docs/knowledge/pitfall-feat-a.md');
    expect(rev.deprecatedKnowledgeCardPath).toBe('docs/knowledge/auto-feat-a.md');

    const headMsg = git(root, 'log', '-1', '--format=%B');
    expect(headMsg).toContain('crucible: revert feat-a');
    expect(headMsg).toContain('Crucible-Slug: feat-a');
    expect(headMsg).toContain('Crucible-Outcome: reverted');
    expect(headMsg).toContain(`Crucible-Reverted-Commit: ${acc.mergedCommitSha}`);

    expect(fs.readFileSync(path.join(root, 'src', 'core.ts'), 'utf8')).toBe('export const coreValue = 1;\n');
    expect(fs.existsSync(path.join(root, 'src', 'added.ts'))).toBe(false);
    expect(fs.existsSync(path.join(root, 'specs', 'feat-a.md'))).toBe(true);
    expect(fs.existsSync(path.join(root, 'specs', 'other-draft.md'))).toBe(true);
    expect(git(root, 'status', '--short')).toBe('?? specs/other-draft.md');

    const cards = new Map(listKnowledgeCards({ repoRoot: root, includeDeprecated: true }).map((c) => [c.card.id, c]));
    expect(cards.get('auto-feat-a')?.freshness).toBe('deprecated');
    expect(cards.get('auto-feat-a')?.card.tags).toContain('reverted');
    expect(cards.get('pitfall-feat-a')?.freshness).toBe('fresh');
    expect(cards.get('existing-core-rule')?.freshness).toBe('fresh');
    expect(cards.get('v2-core-note')?.freshness).toBe('stale');
    const postRevertAudit = auditKnowledgeStore({ repoRoot: root });
    expect(postRevertAudit.passed).toBe(true);
    expect(postRevertAudit.staleCount).toBe(1);

    const discardMd = fs.readFileSync(path.join(root, rev.discardReportPath), 'utf8');
    expect(discardMd).toContain(`\`${acc.mergedCommitSha}\``);
    expect(discardMd).toContain('Broke downstream invariant');

    const ontMd = loadOntologyCatalog({ repoRoot: root }).find((d) => d.id === 'core')!;
    expect(ontMd.playbook.some((p) => p.kind === 'WORKED' && p.ref === 'feat-a')).toBe(false);
    expect(ontMd.playbook.some((p) => p.kind === 'DEAD_END' && p.ref === 'feat-a')).toBe(false);
    const ontResolved = resolveOntologyForPaths({ repoRoot: root, paths: ['src/core.ts'] });
    expect(ontResolved.playbook.some((p) => p.kind === 'WORKED' && p.ref === 'feat-a')).toBe(false);
    expect(ontResolved.playbook.some((p) => p.kind === 'DEAD_END' && p.ref === 'feat-a')).toBe(true);

    const resetTrial = JSON.parse(fs.readFileSync(path.join(root, 'docs', 'trials', 'feat-a.json'), 'utf8')) as TrialRecord;
    expect(resetTrial.mergedCommitSha).toBeNull();
    expect(resetTrial.pendingEvaluators).toEqual([]);
    expect(resetTrial.postMergeRegression).toBe(false);
    expect(withStateDb(root, (db) => db.getTrialRecord('feat-a')?.mergedCommitSha)).toBeNull();
    expect(withStateDb(root, (db) => db.listDiscardRecords({ slug: 'feat-a', kind: 'revert' }).length)).toBe(1);
    expect(fs.existsSync(path.join(root, '.crucible-runtime', 'verify-evidence', 'feat-a.json'))).toBe(false);

    const ledger = readLedgerEntries(root, config);
    expect(ledger.some((e) => e.kind === 'lifecycle' && e.event === 'cancel' && e.slug === 'feat-a' && e.commitSha === rev.revertCommitSha)).toBe(true);

    const overview = fs.readFileSync(path.join(root, '.crucible-runtime', 'overview.md'), 'utf8');
    expect(buildOverviewData(root).recentAccepted.some((r) => r.slug === 'feat-a')).toBe(false);
    expect(overview).toContain('feat-a');
    expect(overview).toContain('Broke downstream invariant');

    // Re-accepting the same slug later shows up in Recent Accepted again
    const wt2 = await startWorktree({ repoRoot: root, slug: 'feat-a' });
    writeFiles(wt2.worktreePath, { 'src/core.ts': 'export const coreValue = 3;\n' });
    git(wt2.worktreePath, 'add', 'src/core.ts');
    git(wt2.worktreePath, 'commit', '-m', 're-implement feat-a');
    const candSha2 = git(wt2.worktreePath, 'rev-parse', 'HEAD');
    const trial2 = makePassedTrial(root, 'feat-a', rev.revertCommitSha, candSha2);
    writeFiles(root, { 'docs/trials/feat-a.json': `${JSON.stringify(trial2, null, 2)}\n` });
    const acc2 = await acceptWorktree({ repoRoot: root, slug: 'feat-a' });
    const recentAfterReaccept = buildOverviewData(root).recentAccepted;
    expect(recentAfterReaccept.some((r) => r.slug === 'feat-a' && r.commitSha === acc2.mergedCommitSha)).toBe(true);
  });
});

describe('revertWorktree resolution, rollbacks, guards & CLI', () => {
  it('enforces exact slug match, double-revert guard, explicit --commit handling, and --no-save-knowledge', async () => {
    const { root } = await initRepo(undefined, {
      'specs/feat-extra.md': '# Feat Extra\n',
      'specs/feat.md': '# Feat\n',
      'specs/direct-one.md': '# Direct One\n',
    });

    const wt = await startWorktree({ repoRoot: root, slug: 'feat-extra' });
    writeFiles(wt.worktreePath, { 'src/extra.ts': 'export const x = 1;\n' });
    git(wt.worktreePath, 'add', 'src/extra.ts');
    git(wt.worktreePath, 'commit', '-m', 'add extra');
    const extraAcc = await acceptWorktree({ repoRoot: root, slug: 'feat-extra' });

    await expect(revertWorktree({ repoRoot: root, slug: 'feat', reason: 'Wrong prefix' })).rejects.toThrow(/No accepted commit found/i);

    writeFiles(root, { 'src/direct.ts': 'export const d = 1;\n' });
    git(root, 'add', 'src/direct.ts');
    git(root, 'commit', '-m', 'direct commit for direct-one');
    const directSha = git(root, 'rev-parse', 'HEAD');

    // Non-ancestor on side branch and root commit rejected
    git(root, 'checkout', '-b', 'side');
    writeFiles(root, { 'src/side.ts': 'export const s = 1;\n' });
    git(root, 'add', 'src/side.ts');
    git(root, 'commit', '-m', 'side commit');
    const sideSha = git(root, 'rev-parse', 'HEAD');
    git(root, 'checkout', 'main');
    const rootSha = git(root, 'rev-list', '--max-parents=0', 'HEAD');

    await expect(revertWorktree({ repoRoot: root, slug: 'direct-one', reason: 'Not on main', commit: sideSha })).rejects.toThrow(/not an ancestor/i);
    await expect(revertWorktree({ repoRoot: root, slug: 'direct-one', reason: 'Mismatched slug', commit: extraAcc.mergedCommitSha })).rejects.toThrow(/Crucible-Slug "feat-extra"/);
    await expect(revertWorktree({ repoRoot: root, slug: 'direct-one', reason: 'Root commit', commit: rootSha })).rejects.toThrow(/root commit/i);

    const directRev = await revertWorktree({ repoRoot: root, slug: 'direct-one', reason: 'Revert 1-parent', commit: directSha, saveKnowledge: false });
    expect(directRev.knowledgeCardPath).toBeUndefined();
    expect(fs.existsSync(path.join(root, 'src', 'direct.ts'))).toBe(false);
    expect(fs.existsSync(path.join(root, 'docs', 'knowledge', 'pitfall-direct-one.md'))).toBe(false);

    // Double-revert rejected both via implicit lookup and explicit --commit
    const revExtra = await revertWorktree({ repoRoot: root, slug: 'feat-extra', reason: 'First revert' });
    expect(revExtra.revertedCommitSha).toBe(extraAcc.mergedCommitSha);
    await expect(revertWorktree({ repoRoot: root, slug: 'feat-extra', reason: 'Second revert' })).rejects.toThrow(/already been reverted/i);
    await expect(revertWorktree({ repoRoot: root, slug: 'feat-extra', reason: 'Second explicit', commit: extraAcc.mergedCommitSha })).rejects.toThrow(/already been reverted/i);
  });

  it('aborts cleanly on revert conflict and rolls back on post-revert build failure', async () => {
    const { root } = await initRepo({
      verifyCommands: [{ name: 'build', command: 'node -e "process.exit(require(\'fs\').existsSync(\'src/must-exist.ts\') ? 0 : 1)"' }],
    }, { 'specs/task-c.md': '# Task C\n' });

    const wt = await startWorktree({ repoRoot: root, slug: 'task-c' });
    writeFiles(wt.worktreePath, { 'src/core.ts': 'export const coreValue = 20;\n', 'src/must-exist.ts': 'export const ok = true;\n' });
    git(wt.worktreePath, 'add', '.');
    git(wt.worktreePath, 'commit', '-m', 'task-c change');
    await acceptWorktree({ repoRoot: root, slug: 'task-c' });

    // Build fails if revert deletes src/must-exist.ts -> rollback to preRevertSha
    const preBuildFailSha = git(root, 'rev-parse', 'HEAD');
    await expect(revertWorktree({ repoRoot: root, slug: 'task-c', reason: 'Break build' })).rejects.toThrow(/Root build failed.*Rolled back/i);
    expect(git(root, 'rev-parse', 'HEAD')).toBe(preBuildFailSha);
    expect(git(root, 'status', '--short')).toBe('');
    expect(fs.existsSync(path.join(root, 'src', 'must-exist.ts'))).toBe(true);

    // Overlapping edit creates a conflict on src/core.ts -> aborts cleanly listing file
    writeFiles(root, { 'src/core.ts': 'export const coreValue = 999;\n' });
    git(root, 'add', 'src/core.ts');
    git(root, 'commit', '-m', 'conflicting edit');
    const preConflictSha = git(root, 'rev-parse', 'HEAD');
    await expect(revertWorktree({ repoRoot: root, slug: 'task-c', reason: 'Conflict test', runBuild: false })).rejects.toThrow(/src\/core\.ts/);
    expect(git(root, 'rev-parse', 'HEAD')).toBe(preConflictSha);
    expect(git(root, 'status', '--short')).toBe('');

    // Resolve conflict commit on another slug to verify runBuild: false bypasses failing build
    writeFiles(root, { 'specs/task-nobuild.md': '# Task NoBuild\n' });
    git(root, 'add', 'specs/task-nobuild.md');
    git(root, 'commit', '-m', 'add spec');
    const wt2 = await startWorktree({ repoRoot: root, slug: 'task-nobuild' });
    writeFiles(wt2.worktreePath, { 'src/extra-nb.ts': 'export const nb = 1;\n' });
    git(wt2.worktreePath, 'add', '.');
    git(wt2.worktreePath, 'commit', '-m', 'nb');
    await acceptWorktree({ repoRoot: root, slug: 'task-nobuild' });
    fs.unlinkSync(path.join(root, 'src', 'must-exist.ts'));
    git(root, 'add', '-A');
    git(root, 'commit', '-m', 'remove must-exist');
    const nbRev = await revertWorktree({ repoRoot: root, slug: 'task-nobuild', reason: 'Bypass build', runBuild: false });
    expect(nbRev.rootBuildRan).toBe(false);
    expect(fs.existsSync(path.join(root, 'src', 'extra-nb.ts'))).toBe(false);
  });

  it('rejects dirty root preconditions and validates CLI revert flags & session ownership', async () => {
    const { root } = await initRepo(undefined, { 'specs/cli-rev.md': '# CLI Rev\n' });
    const wt = await startWorktree({ repoRoot: root, slug: 'cli-rev' });
    writeFiles(wt.worktreePath, { 'src/cli-rev.ts': 'export const v = 1;\n' });
    git(wt.worktreePath, 'add', '.');
    git(wt.worktreePath, 'commit', '-m', 'cli-rev');
    const acc = await acceptWorktree({ repoRoot: root, slug: 'cli-rev' });

    const cases: Array<{ name: string; setup: () => void; cleanup: () => void; match: RegExp }> = [
      {
        name: 'modified tracked file',
        setup: () => fs.writeFileSync(path.join(root, 'src', 'core.ts'), 'dirty\n', 'utf8'),
        cleanup: () => git(root, 'checkout', '--', 'src/core.ts'),
        match: /uncommitted tracked changes/i,
      },
      {
        name: 'staged file',
        setup: () => { fs.writeFileSync(path.join(root, 'src', 'staged.ts'), 's\n', 'utf8'); git(root, 'add', 'src/staged.ts'); },
        cleanup: () => { git(root, 'reset', 'HEAD', '--', 'src/staged.ts'); fs.unlinkSync(path.join(root, 'src', 'staged.ts')); },
        match: /staged changes/i,
      },
      {
        name: 'disallowed untracked file',
        setup: () => fs.writeFileSync(path.join(root, 'stray.txt'), 'stray\n', 'utf8'),
        cleanup: () => fs.unlinkSync(path.join(root, 'stray.txt')),
        match: /unrelated uncommitted changes/i,
      },
      {
        name: 'wrong branch',
        setup: () => git(root, 'checkout', '-b', 'feature-branch'),
        cleanup: () => git(root, 'checkout', 'main'),
        match: /must be on "main"/i,
      },
    ];
    for (const tc of cases) {
      tc.setup();
      try {
        await expect(revertWorktree({ repoRoot: root, slug: 'cli-rev', reason: tc.name })).rejects.toThrow(tc.match);
      } finally {
        tc.cleanup();
      }
    }

    expect((VALUE_FLAGS as readonly string[]).includes('--commit')).toBe(true);
    expect(positionalArgs(['cli-rev', '--commit', acc.mergedCommitSha, '--reason', 'bad'])).toEqual(['cli-rev']);

    let helpOut = '';
    expect(await runCli(['--help'], { writeOut: (t) => { helpOut += t; } })).toBe(0);
    expect(helpOut).toContain('revert <slug> --reason');

    await expect(runCli(['revert', 'cli-rev', '--repo', root])).rejects.toThrow(/revert requires <slug> and --reason/);
    await expect(runCli(['revert', 'cli-rev', '--reason', 'bad', '--commit', 'not-hex', '--repo', root])).rejects.toThrow(/Invalid --commit/);

    writeFiles(root, {
      '.crucible-runtime/chat-sessions/task-owners.json': JSON.stringify({
        schemaVersion: 'crucible-task-owners-v1',
        owners: { 'cli-rev': { slug: 'cli-rev', sessionId: 'owner-1', state: 'active', createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z' } },
      }),
    });
    await expect(
      runCli(['revert', 'cli-rev', '--reason', 'hijack', '--repo', root], { env: { ...process.env, [CHAT_SESSION_ENV_VAR]: 'other-2' } }),
    ).rejects.toThrow(/Session scope violation/i);

    let cliOut = '';
    const code = await runCli(
      ['revert', 'cli-rev', '--reason', 'CLI revert', '--commit', acc.mergedCommitSha.slice(0, 10), '--no-save-knowledge', '--no-build', '--repo', root],
      {
        env: { ...process.env, [CHAT_SESSION_ENV_VAR]: 'owner-1' },
        writeOut: (t) => { cliOut += t; },
      },
    );
    expect(code).toBe(0);
    expect(cliOut).toContain('Reverted cli-rev');
    expect(fs.existsSync(path.join(root, 'src', 'cli-rev.ts'))).toBe(false);
  });
});
