import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runCli, VALUE_FLAGS } from '../../../src/cli.js';
import { DEFAULT_CONFIG } from '../../../src/config.js';
import {
  auditKnowledgeStore,
  computeFileGitBlobSha,
  computeGitBlobSha,
  DEFAULT_FORGE_KNOWLEDGE_MIN_SCORE,
  DEFAULT_MAX_KNOWLEDGE_BODY_CHARS,
  evaluateKnowledgeCardFreshness,
  formatKnowledgeContextBlock,
  isAutoKnowledgeCard,
  KNOWLEDGE_INDEX_CACHE_KEY,
  KNOWLEDGE_INDEX_SCHEMA_VERSION,
  listKnowledgeCards,
  parseKnowledgeCardMarkdown,
  rebuildKnowledgeIndex,
  refreshKnowledgeCardAnchors,
  refreshOverlappingKnowledgeAnchors,
  renderKnowledgeCardMarkdown,
  saveAcceptKnowledgeCard,
  saveKnowledgeCard,
  scoreAnchorPathMatch,
  searchKnowledgeCards,
  tokenizeKnowledgeText,
} from '../../../src/intelligence/knowledge/knowledge-store.js';
import { getStateDbPath, withStateDb } from '../../../src/infrastructure/database/state-db.js';
import { updateTaskOverview } from '../../../src/infrastructure/database/state-snapshot.js';
import type { CrucibleConfig, KnowledgeCard, TrialRecord } from '../../../src/types.js';
import { acceptWorktree, discardWorktree, startWorktree } from '../../../src/execution/worktree/worktree.js';

const tempDirs: string[] = [];

function makeRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crucible-knowledge-'));
  tempDirs.push(dir);
  return dir;
}

function writeRepoFile(repoRoot: string, relPath: string, content: string): void {
  const full = path.join(repoRoot, ...relPath.split('/'));
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
}

async function execCli(cwd: string, argv: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  let stdout = '';
  let stderr = '';
  const code = await runCli(argv, {
    cwd,
    writeOut: (t) => { stdout += t; },
    writeErr: (t) => { stderr += t; },
  });
  return { code, stdout, stderr };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

describe('Git blob SHA and path safety', () => {
  it.each([
    ['', 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391'],
    ['hello\n', 'ce013625030ba8dba906f756967f9e9ca394464a'],
  ])('matches canonical git hash-object for %j', (input, expected) => {
    expect(computeGitBlobSha(input)).toBe(expected);
  });

  it('rejects path traversal, absolute paths, .git paths, and escaping symlinks/junctions', () => {
    const repo = makeRepo();
    const outside = makeRepo();
    writeRepoFile(repo, 'src/ok.ts', 'hello\n');
    writeRepoFile(outside, 'secret.txt', 'secret\n');

    expect(computeFileGitBlobSha(repo, 'src/ok.ts')).toBe('ce013625030ba8dba906f756967f9e9ca394464a');
    expect(computeFileGitBlobSha(repo, 'src/missing.ts')).toBeNull();
    expect(computeFileGitBlobSha(repo, 'src')).toBeNull();

    for (const bad of ['../outside.txt', '/etc/passwd', 'C:\\Windows\\win.ini', '.git/HEAD']) {
      expect(() => computeFileGitBlobSha(repo, bad)).toThrow();
    }

    const linkDir = path.join(repo, 'escaped-dir');
    fs.symlinkSync(outside, linkDir, process.platform === 'win32' ? 'junction' : 'dir');
    expect(() => computeFileGitBlobSha(repo, 'escaped-dir/secret.txt')).toThrow(/escapes repository root/);
  });
});

describe('Markdown round-trip, validation, and staleness lifecycle', () => {
  it('round-trips canonical card markdown losslessly including body bullets', () => {
    const base: Omit<KnowledgeCard, 'relPath' | 'bodyChars'> = {
      id: 'wal-locking',
      title: 'SQLite WAL Handle Lifecycle',
      kind: 'pitfall',
      status: 'active',
      feature: 'state-db',
      subsystem: 'sqlite',
      tags: ['sqlite', 'windows'],
      anchors: ['src/state-db.ts'],
      anchorBlobs: { 'src/state-db.ts': 'ce013625030ba8dba906f756967f9e9ca394464a' },
      updatedAt: '2026-12-06T00:00:00.000Z',
      body: '- **Rule:** Always close handles via withStateDb.\nKeep transactions short.',
    };
    const md = renderKnowledgeCardMarkdown(base);
    const { card, errors } = parseKnowledgeCardMarkdown({
      id: base.id,
      relPath: 'docs/knowledge/wal-locking.md',
      markdown: md,
    });
    expect(errors).toEqual([]);
    expect(card).toEqual({
      ...base,
      relPath: 'docs/knowledge/wal-locking.md',
      bodyChars: base.body.length,
    });
  });

  it('enforces body length ceiling and --force overwrite protection', () => {
    const repo = makeRepo();
    writeRepoFile(repo, 'src/a.ts', 'export const a = 1;\n');

    expect(() => saveKnowledgeCard({
      repoRoot: repo,
      id: 'too-long',
      title: 'Too Long',
      kind: 'decision',
      body: 'x'.repeat(DEFAULT_MAX_KNOWLEDGE_BODY_CHARS + 1),
    })).toThrow(/exceeds max length/);

    const created = saveKnowledgeCard({
      repoRoot: repo,
      id: 'card-one',
      title: 'Initial Title',
      kind: 'decision',
      anchors: ['src/a.ts'],
      body: 'Initial body.',
    });
    expect(created.freshness).toBe('fresh');

    expect(() => saveKnowledgeCard({
      repoRoot: repo,
      id: 'card-one',
      title: 'Updated Title',
      kind: 'decision',
      body: 'Overwrite attempt.',
    })).toThrow(/already exists/);

    const overwritten = saveKnowledgeCard({
      repoRoot: repo,
      id: 'card-one',
      title: 'Updated Title',
      kind: 'architecture',
      anchors: ['src/a.ts'],
      body: 'Overwritten body.',
      force: true,
    });
    expect(overwritten.card.title).toBe('Updated Title');
    expect(overwritten.card.kind).toBe('architecture');
  });

  it('detects modified and missing anchors as stale and restores fresh via refresh', () => {
    const repo = makeRepo();
    writeRepoFile(repo, 'src/a.ts', 'v1\n');
    writeRepoFile(repo, 'src/b.ts', 'v1\n');

    const saved = saveKnowledgeCard({
      repoRoot: repo,
      id: 'multi-anchor',
      title: 'Multi Anchor',
      kind: 'pitfall',
      anchors: ['src/a.ts', 'src/b.ts'],
      body: 'Watch both files.',
    });
    expect(saved.freshness).toBe('fresh');

    writeRepoFile(repo, 'src/a.ts', 'v2\n');
    const modEval = evaluateKnowledgeCardFreshness(repo, saved.card);
    expect(modEval.freshness).toBe('stale');
    expect(modEval.staleAnchors).toEqual([
      {
        path: 'src/a.ts',
        expectedBlob: saved.card.anchorBlobs['src/a.ts'],
        actualBlob: computeGitBlobSha('v2\n'),
        reason: 'modified',
      },
    ]);

    const refreshedMod = refreshKnowledgeCardAnchors({ repoRoot: repo, id: 'multi-anchor' });
    expect(refreshedMod.freshness).toBe('fresh');

    fs.rmSync(path.join(repo, 'src', 'b.ts'));
    const missingEval = evaluateKnowledgeCardFreshness(repo, refreshedMod.card);
    expect(missingEval.freshness).toBe('stale');
    expect(missingEval.staleAnchors[0]?.reason).toBe('missing');

    expect(() => refreshKnowledgeCardAnchors({ repoRoot: repo, id: 'multi-anchor' })).toThrow(/anchor file missing/);

    const pruned = refreshKnowledgeCardAnchors({ repoRoot: repo, id: 'multi-anchor', pruneMissing: true });
    expect(pruned.freshness).toBe('fresh');
    expect(pruned.card.anchors).toEqual(['src/a.ts']);
  });
});

describe('SQLite index caching, tokenization, and deterministic search', () => {
  it('handles empty store gracefully and tracks SQLite cache hits/invalidations', () => {
    const repo = makeRepo();
    const emptyRes = searchKnowledgeCards({ repoRoot: repo, query: 'anything' });
    expect(emptyRes).toEqual({
      hits: [],
      totalIndexed: 0,
      skippedStale: 0,
      skippedDeprecated: 0,
      cacheHit: false,
    });
    expect(auditKnowledgeStore({ repoRoot: repo }).passed).toBe(true);

    writeRepoFile(repo, 'src/cache.ts', 'export const k = 1;\n');
    saveKnowledgeCard({
      repoRoot: repo,
      id: 'cache-card',
      title: 'Cache Card',
      kind: 'convention',
      anchors: ['src/cache.ts'],
      body: 'Cache body.',
    });

    // saveKnowledgeCard rebuilt the index, so search hits cache immediately
    const hit1 = searchKnowledgeCards({ repoRoot: repo, query: 'cache' });
    expect(hit1.cacheHit).toBe(true);
    expect(hit1.hits).toHaveLength(1);

    // Deleting SQLite DB forces clean rebuild on next search
    for (const suf of ['', '-wal', '-shm']) fs.rmSync(`${getStateDbPath(repo)}${suf}`, { force: true });
    const missAfterDelete = searchKnowledgeCards({ repoRoot: repo, query: 'cache' });
    expect(missAfterDelete.cacheHit).toBe(false);
    expect(missAfterDelete.hits).toHaveLength(1);

    const hit2 = searchKnowledgeCards({ repoRoot: repo, query: 'cache' });
    expect(hit2.cacheHit).toBe(true);

    // Direct external edit to markdown file invalidates fingerprint
    const cardPath = path.join(repo, 'docs', 'knowledge', 'cache-card.md');
    fs.writeFileSync(cardPath, fs.readFileSync(cardPath, 'utf8').replace('Cache body.', 'Updated external body.'), 'utf8');
    const missAfterEdit = searchKnowledgeCards({ repoRoot: repo, query: 'external' });
    expect(missAfterEdit.cacheHit).toBe(false);
    expect(missAfterEdit.hits[0]?.card.id).toBe('cache-card');
  });

  it('tokenizes camelCase/snake_case and Japanese 2-grams and ranks deterministically', () => {
    expect(tokenizeKnowledgeText('getUserProfile snake_case 日本語検索')).toEqual(
      expect.arrayContaining(['get', 'user', 'profile', 'getuserprofile', 'snake', 'case', '日本', '本語', '語検', '検索']),
    );

    const repo = makeRepo();
    writeRepoFile(repo, 'src/auth/token.ts', 'export const t = 1;\n');
    writeRepoFile(repo, 'src/auth/session.ts', 'export const s = 1;\n');
    writeRepoFile(repo, 'src/db/wal.ts', 'export const w = 1;\n');

    saveKnowledgeCard({
      repoRoot: repo,
      id: 'exact-anchor',
      title: 'Token Handling',
      kind: 'architecture',
      anchors: ['src/auth/token.ts'],
      tags: ['auth'],
      body: 'Token validation rules.',
    });
    saveKnowledgeCard({
      repoRoot: repo,
      id: 'dir-sibling',
      title: 'Session Store',
      kind: 'convention',
      anchors: ['src/auth/session.ts'],
      body: '日本語検索キャッシュの利用方針。',
    });
    saveKnowledgeCard({
      repoRoot: repo,
      id: 'stale-card',
      title: 'WAL Pitfall',
      kind: 'pitfall',
      anchors: ['src/db/wal.ts'],
      body: 'Token validation inside WAL transactions.',
    });
    saveKnowledgeCard({
      repoRoot: repo,
      id: 'deprecated-card',
      title: 'Old Token Approach',
      kind: 'decision',
      status: 'deprecated',
      anchors: ['src/auth/token.ts'],
      body: 'Deprecated token notes.',
    });
    // Tie-break pair
    saveKnowledgeCard({ repoRoot: repo, id: 'tie-b', title: 'Shared Topic', kind: 'runbook', body: 'Identical keyword alpha.' });
    saveKnowledgeCard({ repoRoot: repo, id: 'tie-a', title: 'Shared Topic', kind: 'runbook', body: 'Identical keyword alpha.' });

    // Make stale-card stale
    writeRepoFile(repo, 'src/db/wal.ts', 'export const w = 2;\n');

    // Exact anchor match > same-dir sibling; deprecated skipped
    const pathRes = searchKnowledgeCards({ repoRoot: repo, paths: ['src/auth/token.ts'] });
    expect(pathRes.hits.map((h) => h.card.id)).toEqual(['exact-anchor', 'dir-sibling']);
    expect(pathRes.skippedDeprecated).toBe(1);

    // Japanese 2-gram query
    const jpRes = searchKnowledgeCards({ repoRoot: repo, query: '日本語検索' });
    expect(jpRes.hits.map((h) => h.card.id)).toEqual(['dir-sibling']);

    // Stale excluded by default, included with penalty when includeStale: true
    const defaultTokenRes = searchKnowledgeCards({ repoRoot: repo, query: 'token validation' });
    expect(defaultTokenRes.hits.map((h) => h.card.id)).toEqual(['exact-anchor']);
    expect(defaultTokenRes.skippedStale).toBe(1);

    const withStaleRes = searchKnowledgeCards({ repoRoot: repo, query: 'token validation', includeStale: true });
    expect(withStaleRes.hits.map((h) => h.card.id)).toEqual(['exact-anchor', 'stale-card']);
    expect(withStaleRes.hits[0]!.score).toBeGreaterThan(withStaleRes.hits[1]!.score);

    // Deterministic tie-breaking by id ascending
    const tieRes = searchKnowledgeCards({ repoRoot: repo, query: 'alpha' });
    expect(tieRes.hits.map((h) => h.card.id)).toEqual(['tie-a', 'tie-b']);

    // formatKnowledgeContextBlock maxChars + [STALE] annotation
    const block = formatKnowledgeContextBlock(withStaleRes.hits, { maxChars: 160 });
    expect(block.length).toBeLessThanOrEqual(160);
    expect(block).toContain('## Relevant Knowledge Cards');

    const fullBlock = formatKnowledgeContextBlock(withStaleRes.hits, { maxChars: 3600 });
    expect(fullBlock).toContain('stale-card: WAL Pitfall [STALE]');
  });
});

describe('CLI knowledge integration', () => {
  it('supports add, list, search, check (--strict), refresh, reindex, and error handling', async () => {
    for (const flag of ['--tags', '--tag', '--anchors', '--body', '--body-file', '--limit', '--max-chars']) {
      expect(VALUE_FLAGS).toContain(flag);
    }

    const repo = makeRepo();
    writeRepoFile(repo, 'src/core.ts', 'export const v = 1;\n');
    writeRepoFile(repo, 'notes.txt', 'Use atomic writes for runtime snapshots.');

    const addRes = await execCli(repo, [
      'knowledge', 'add', 'atomic-writes',
      '--title', 'Atomic Runtime Writes',
      '--kind', 'convention',
      '--feature', 'storage',
      '--tags', 'atomic,fs',
      '--anchors', 'src/core.ts',
      '--body-file', 'notes.txt',
      '--json',
    ]);
    expect(addRes.code).toBe(0);
    expect(JSON.parse(addRes.stdout).freshness).toBe('fresh');

    const listRes = await execCli(repo, ['knowledge', 'list', '--tag', 'atomic', '--json']);
    expect(listRes.code).toBe(0);
    expect(JSON.parse(listRes.stdout).total).toBe(1);
    expect(listKnowledgeCards({ repoRoot: repo, tags: ['atomic'] })).toHaveLength(1);

    const searchPrompt = await execCli(repo, ['knowledge', 'search', 'atomic', 'snapshots', '--prompt', '--max-chars', '500']);
    expect(searchPrompt.code).toBe(0);
    expect(searchPrompt.stdout).toContain('atomic-writes: Atomic Runtime Writes');

    // Modify anchored file -> check passes normally (warning), fails under --strict
    writeRepoFile(repo, 'src/core.ts', 'export const v = 2;\n');
    const warnCheck = await execCli(repo, ['knowledge', 'check']);
    expect(warnCheck.code).toBe(0);
    expect(warnCheck.stdout).toContain('STALE_ANCHORS');

    const strictCheck = await execCli(repo, ['knowledge', 'check', '--strict', '--json']);
    expect(strictCheck.code).toBe(1);
    expect(JSON.parse(strictCheck.stdout).staleCount).toBe(1);

    const refreshRes = await execCli(repo, ['knowledge', 'refresh', 'atomic-writes', '--json']);
    expect(refreshRes.code).toBe(0);
    expect(JSON.parse(refreshRes.stdout).freshness).toBe('fresh');

    const reindexRes = await execCli(repo, ['knowledge', 'reindex', '--json']);
    expect(reindexRes.code).toBe(0);
    expect(JSON.parse(reindexRes.stdout).totalIndexed).toBe(1);

    const postRefreshStrict = await execCli(repo, ['knowledge', 'check', '--strict']);
    expect(postRefreshStrict.code).toBe(0);

    await expect(runCli(['knowledge', 'bogus'], { cwd: repo })).rejects.toThrow(/Unknown knowledge subcommand/);
    const rebuilt = rebuildKnowledgeIndex({ repoRoot: repo });
    expect(rebuilt.rebuilt).toBe(true);
  });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'core.autocrlf=false', ...args], {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
  }).trim();
}

function initGitRepo(extraFiles: Record<string, string> = {}): { repo: string; config: CrucibleConfig; brainDir: string } {
  const repo = makeRepo();
  const brainDir = makeRepo();
  git(repo, 'init', '-b', 'main');
  git(repo, 'config', 'user.name', 'Test');
  git(repo, 'config', 'user.email', 'test@local');
  git(repo, 'config', 'core.autocrlf', 'false');
  const config: CrucibleConfig = {
    ...structuredClone(DEFAULT_CONFIG),
    verifyCommands: [{ name: 'test', command: 'node -e "process.exit(0)"' }],
  };
  writeRepoFile(repo, 'crucible.config.json', JSON.stringify(config, null, 2));
  writeRepoFile(repo, '.gitignore', '.crucible-runtime/\n');
  writeRepoFile(repo, 'src/core.ts', 'export const core = 1;\n');
  for (const [rel, content] of Object.entries(extraFiles)) writeRepoFile(repo, rel, content);
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'init');
  return { repo, config, brainDir };
}

function makeTrial(overrides: Partial<TrialRecord> = {}): TrialRecord {
  return {
    schemaVersion: 'crucible-task-review-v1',
    slug: 'task-one',
    specPath: 'specs/task-one.md',
    baseRef: 'main',
    baseCommitSha: '0'.repeat(40),
    candidateCommitSha: '1'.repeat(40),
    mergedCommitSha: null,
    mode: 'audit',
    roundCount: 1,
    deterministicPassed: true,
    overallRecommendation: 'APPROVE',
    canMerge: true,
    postMergeRegression: false,
    pendingEvaluators: [],
    evaluatorResults: [{
      evaluatorId: 'antigravity',
      label: 'Agy',
      provider: 'agy',
      model: 'm',
      effort: 'high',
      required: true,
      quotaExempt: false,
      status: 'COMPLETED',
      durationMs: 1,
      observedModel: 'm',
      quotaReason: null,
      errorMessage: null,
      blackbox: null,
      audit: { recommendation: 'APPROVE', conceptualIntegrityScore: 9, summary: 'clean', discardRationale: null, findings: [] },
    }],
    createdAt: '2026-12-07T00:00:00.000Z',
    updatedAt: '2026-12-07T00:00:00.000Z',
    ...overrides,
  };
}

describe('Automatic knowledge capture and anchor refresh', () => {
  it.each([
    ['trivial 1-shot accept', { verifyAttempts: 1, deliveredLines: 30 }],
    ['clean 1-round blind accept', { verifyAttempts: 1, deliveredLines: 50, trial: makeTrial() }],
    ['feature below 120 lines', { verifyAttempts: 1, deliveredLines: 119, feature: 'auth' }],
  ])('saveAcceptKnowledgeCard returns null for %s', (_label, opts) => {
    const repo = makeRepo();
    writeRepoFile(repo, 'src/a.ts', 'export const a = 1;\n');
    const res = saveAcceptKnowledgeCard({
      repoRoot: repo,
      slug: 'trivial-task',
      changedFiles: ['src/a.ts'],
      ...opts,
    });
    expect(res).toBeNull();
    expect(fs.existsSync(path.join(repo, 'docs', 'knowledge', 'auto-trivial-task.md'))).toBe(false);
  });

  it('saveAcceptKnowledgeCard captures active pitfall/decision cards idempotently within body cap', () => {
    const repo = makeRepo();
    const files: string[] = [];
    for (let i = 0; i < 10; i += 1) {
      const rel = `src/m-${i}.ts`;
      writeRepoFile(repo, rel, `export const m${i} = ${i};\n`);
      files.push(rel);
    }
    writeRepoFile(
      repo,
      'specs/rework-task.md',
      [
        '# Rework Task Spec',
        '- **Feature:** knowledge-rag',
        '- **Subsystem:** storage',
        '',
        '## Problem & Motivation',
        'A'.repeat(500),
        '',
        '## Goals',
        'Secondary goal text.',
      ].join('\n'),
    );

    const longSummary = 'F'.repeat(500);
    const blindTrial = makeTrial({
      slug: 'rework-task',
      roundCount: 2,
      overallRecommendation: 'FIX',
      evaluatorResults: [{
        evaluatorId: 'codex',
        label: 'Codex',
        provider: 'codex',
        model: 'm',
        effort: 'ultra',
        required: false,
        quotaExempt: true,
        status: 'COMPLETED',
        durationMs: 1,
        observedModel: 'm',
        quotaReason: null,
        errorMessage: null,
        blackbox: null,
        audit: {
          recommendation: 'FIX',
          conceptualIntegrityScore: 6,
          summary: 'needs fix',
          discardRationale: null,
          findings: [
            { id: 'F1', severity: 4, category: 'edge-case', filePath: 'src/m-0.ts', summary: longSummary, action: 'fix' },
            { id: 'F2', severity: 2, category: 'edge-case', filePath: 'src/m-1.ts', summary: 'minor', action: 'note' },
          ],
        },
      }],
    });

    const pitfall = saveAcceptKnowledgeCard({
      repoRoot: repo,
      slug: 'rework-task',
      specRelPath: 'specs/rework-task.md',
      changedFiles: [...files, 'src/missing.ts', '../outside.ts'],
      deliveredLines: 24,
      verifyAttempts: 2,
      trial: blindTrial,
    });
    expect(pitfall).not.toBeNull();
    expect(pitfall!.freshness).toBe('fresh');
    expect(pitfall!.card).toMatchObject({
      id: 'auto-rework-task',
      kind: 'pitfall',
      status: 'active',
      feature: 'knowledge-rag',
      subsystem: 'storage',
    });
    expect(pitfall!.card.tags).toEqual(['auto', 'pitfall', 'rework-task', 'blind', 'rework']);
    expect(pitfall!.card.anchors).toHaveLength(8);
    expect(pitfall!.card.anchorBlobs['src/m-0.ts']).toBe(computeFileGitBlobSha(repo, 'src/m-0.ts'));
    expect(pitfall!.card.bodyChars).toBeLessThanOrEqual(DEFAULT_MAX_KNOWLEDGE_BODY_CHARS);
    expect(pitfall!.card.body).toContain('Resolved Blind Findings');

    // Idempotent upsert on re-run updates same card without duplicates
    const updated = saveAcceptKnowledgeCard({
      repoRoot: repo,
      slug: 'rework-task',
      specRelPath: 'specs/rework-task.md',
      changedFiles: ['src/m-0.ts'],
      deliveredLines: 140,
      verifyAttempts: 1,
      feature: 'knowledge-rag',
    });
    expect(updated!.card.id).toBe('auto-rework-task');
    expect(updated!.card.kind).toBe('decision');
    expect(listKnowledgeCards({ repoRoot: repo })).toHaveLength(1);

    // Substantive feature accept >= 120 lines creates active decision card
    const decision = saveAcceptKnowledgeCard({
      repoRoot: repo,
      slug: 'feature-task',
      changedFiles: ['src/m-1.ts'],
      deliveredLines: 120,
      verifyAttempts: 1,
      subsystem: 'cli',
    });
    expect(decision!.card.id).toBe('auto-feature-task');
    expect(decision!.card.kind).toBe('decision');
    expect(decision!.card.status).toBe('active');
    expect(auditKnowledgeStore({ repoRoot: repo, strict: true }).passed).toBe(true);
  });

  it('refreshOverlappingKnowledgeAnchors refreshes stale overlapping active cards only', () => {
    const repo = makeRepo();
    writeRepoFile(repo, 'src/shared.ts', 'v1\n');
    writeRepoFile(repo, 'src/other.ts', 'v1\n');
    writeRepoFile(repo, 'src/gone.ts', 'v1\n');

    saveKnowledgeCard({ repoRoot: repo, id: 'overlap-active', title: 'Overlap', kind: 'decision', anchors: ['src/shared.ts', 'src/gone.ts'], body: 'Active overlap.' });
    saveKnowledgeCard({ repoRoot: repo, id: 'excluded-active', title: 'Excluded', kind: 'decision', anchors: ['src/shared.ts'], body: 'Excluded overlap.' });
    saveKnowledgeCard({ repoRoot: repo, id: 'unrelated-active', title: 'Unrelated', kind: 'decision', anchors: ['src/other.ts'], body: 'Other file.' });
    saveKnowledgeCard({ repoRoot: repo, id: 'deprecated-overlap', title: 'Deprecated', kind: 'decision', status: 'deprecated', anchors: ['src/shared.ts'], body: 'Old.' });

    writeRepoFile(repo, 'src/shared.ts', 'v2\n');
    writeRepoFile(repo, 'src/other.ts', 'v2\n');
    fs.rmSync(path.join(repo, 'src', 'gone.ts'));

    const res = refreshOverlappingKnowledgeAnchors({
      repoRoot: repo,
      changedFiles: ['src/shared.ts'],
      excludeCardIds: ['excluded-active'],
    });
    expect(res).toEqual({
      refreshedIds: ['overlap-active'],
      refreshedPaths: ['docs/knowledge/overlap-active.md'],
    });

    const cards = new Map(listKnowledgeCards({ repoRoot: repo, includeDeprecated: true }).map((e) => [e.card.id, e]));
    expect(cards.get('overlap-active')?.freshness).toBe('fresh');
    expect(cards.get('overlap-active')?.card.anchorBlobs['src/shared.ts']).toBe(computeFileGitBlobSha(repo, 'src/shared.ts'));
    expect(cards.get('excluded-active')?.freshness).toBe('stale');
    expect(cards.get('unrelated-active')?.freshness).toBe('stale');
    expect(cards.get('deprecated-overlap')?.freshness).toBe('deprecated');
  });

  it('wires default pitfall capture on discard without auto-capture or blind anchor refresh on accept', async () => {
    const { repo, brainDir } = initGitRepo({
      'specs/disc-task.md': '# Disc Task\n- **Feature:** core\n\n## Target Scope\n- `src/core.ts`\n',
      'specs/disc-optout.md': '# Disc Optout\n\n## Target Scope\n- `src/core.ts`\n',
      'specs/acc-task.md': '# Accept Task\n- **Feature:** core\n\n## Problem & Motivation\nCapture rework lessons automatically.\n\n## Target Scope\n- `src/core.ts`\n',
    });
    const origCoreSha = computeFileGitBlobSha(repo, 'src/core.ts');
    saveKnowledgeCard({
      repoRoot: repo,
      id: 'existing-core-rule',
      title: 'Existing Core Rule',
      kind: 'convention',
      anchors: ['src/core.ts'],
      body: 'Keep core deterministic.',
    });
    git(repo, 'add', '.');
    git(repo, 'commit', '-m', 'add existing card');

    // 1. Default discardWorktree does NOT create a pitfall card; saveKnowledge: true opts in
    await startWorktree({ repoRoot: repo, slug: 'disc-optout' });
    const discDefault = await discardWorktree({ repoRoot: repo, slug: 'disc-optout', reason: 'Default DB only', brainDir });
    expect(discDefault.knowledgeCardPath).toBeUndefined();
    expect(fs.existsSync(path.join(repo, 'docs', 'knowledge', 'pitfall-disc-optout.md'))).toBe(false);

    await startWorktree({ repoRoot: repo, slug: 'disc-task' });
    const discOptIn = await discardWorktree({ repoRoot: repo, slug: 'disc-task', reason: 'Broken state', saveKnowledge: true, brainDir });
    expect(discOptIn.knowledgeCardPath).toBe('docs/knowledge/pitfall-disc-task.md');
    expect(fs.existsSync(path.join(repo, 'docs', 'knowledge', 'pitfall-disc-task.md'))).toBe(true);

    // 2. CLI cancel skips pitfall card by default and honors --no-save-knowledge
    await startWorktree({ repoRoot: repo, slug: 'disc-optout' });
    const cliOptOut = await execCli(repo, ['cancel', 'disc-optout', '--reason', 'CLI default', '--no-save-knowledge']);
    expect(cliOptOut.code).toBe(0);
    expect(fs.existsSync(path.join(repo, 'docs', 'knowledge', 'pitfall-disc-optout.md'))).toBe(false);

    // 3. acceptWorktree with verifyAttempts >= 2 creates NO auto-* card and leaves overlapping cards stale
    const wt = await startWorktree({ repoRoot: repo, slug: 'acc-task' });
    writeRepoFile(wt.worktreePath, 'src/core.ts', 'export const core = 2;\n');
    git(wt.worktreePath, 'add', 'src/core.ts');
    git(wt.worktreePath, 'commit', '-m', 'update core');
    updateTaskOverview(repo, 'acc-task', { phase: 'VERIFY_FAILED', verifyAttempts: 2, note: 'rework needed' });

    await acceptWorktree({ repoRoot: repo, slug: 'acc-task', brainDir });
    expect(git(repo, 'status', '--short')).toBe('');
    expect(fs.existsSync(path.join(repo, 'docs', 'knowledge', 'auto-acc-task.md'))).toBe(false);
    expect(git(repo, 'log', '-1', '--format=%s')).toBe('crucible: accept acc-task');

    const audit = auditKnowledgeStore({ repoRoot: repo });
    expect(audit.passed).toBe(true);
    expect(audit.staleCount).toBe(1);
    expect(auditKnowledgeStore({ repoRoot: repo, strict: true }).passed).toBe(false);
    const cards = new Map(audit.cards.map((c) => [c.card.id, c]));
    expect(cards.has('auto-acc-task')).toBe(false);
    expect(cards.get('existing-core-rule')?.freshness).toBe('stale');
    expect(cards.get('existing-core-rule')?.card.anchorBlobs['src/core.ts']).toBe(origCoreSha);
  });

  it.each([
    [{ id: 'auto-foo', tags: [] }, true],
    [{ id: 'legacy-note', tags: ['auto'] }, true],
    [{ id: 'legacy-note', tags: ['AUTO'] }, true],
    [{ id: 'manual-rule', tags: ['convention'] }, false],
    [{ id: 'pitfall-foo', tags: ['discard', 'pitfall'] }, false],
  ])('isAutoKnowledgeCard(%j) === %s', (card, expected) => {
    expect(isAutoKnowledgeCard(card)).toBe(expected);
  });

  it('keeps frozen auto-* cards searchable by default while excludeAuto skips them and auditKnowledgeStore passes', () => {
    const repo = makeRepo();
    writeRepoFile(repo, 'src/shared.ts', 'export const s = 1;\n');
    saveKnowledgeCard({
      repoRoot: repo, id: 'auto-fresh-card', title: 'Auto Fresh', kind: 'decision',
      tags: ['auto'], anchors: ['src/shared.ts'], body: 'Shared guidance.',
    });
    saveKnowledgeCard({
      repoRoot: repo, id: 'auto-stale-card', title: 'Auto Stale', kind: 'pitfall',
      tags: ['auto'], anchors: ['src/shared.ts'], body: 'Shared stale guidance.',
    });
    saveKnowledgeCard({
      repoRoot: repo, id: 'manual-tagged-auto', title: 'Manual Auto Tag', kind: 'convention',
      tags: ['auto'], anchors: ['src/shared.ts'], body: 'Shared tagged guidance.',
    });
    saveKnowledgeCard({
      repoRoot: repo, id: 'manual-curated', title: 'Curated Rule', kind: 'convention',
      anchors: ['src/shared.ts'], body: 'Shared curated guidance.',
    });
    writeRepoFile(repo, 'src/shared.ts', 'export const s = 2;\n');

    const defaultSearch = searchKnowledgeCards({ repoRoot: repo, query: 'shared', includeStale: true });
    expect(defaultSearch.hits.map((h) => h.card.id).sort()).toEqual([
      'auto-fresh-card', 'auto-stale-card', 'manual-curated', 'manual-tagged-auto',
    ]);
    expect('skippedAuto' in defaultSearch).toBe(false);

    const excluded = searchKnowledgeCards({ repoRoot: repo, query: 'shared', includeStale: true, excludeAuto: true });
    expect(excluded.hits.map((h) => h.card.id)).toEqual(['manual-curated']);
    expect(excluded.skippedAuto).toBe(3);

    const audit = auditKnowledgeStore({ repoRoot: repo });
    expect(audit.passed).toBe(true);
    expect(audit.totalCards).toBe(4);
    expect(audit.staleCount).toBe(4);
  });
});

describe('Knowledge scoring hardening, stopword filtering, v2 index, and subsystem scoping', () => {
  it.each([
    ['src/auth/token.ts', 'src/auth/token.ts', 100],
    ['src/auth/token.ts', 'src/auth/session.ts', 40],
    ['src/auth/token.ts', 'src/auth/sub/helper.ts', 40],
    ['src/auth/sub/helper.ts', 'src/auth/token.ts', 40],
    ['simulation/Water/A.cs', 'simulation/Terrain/B.cs', 0],
    ['src/a.ts', 'src/b.ts', 0],
    ['documents/a.md', 'documents/sub/b.md', 0],
    ['a.ts', 'b.ts', 0],
  ])('scoreAnchorPathMatch(%j, %j) === %i', (anchor, queryPath, expected) => {
    expect(scoreAnchorPathMatch(anchor, queryPath)).toBe(expected);
  });

  it('indexes anchor stems and barrel parent dirs under v2 schema, rebuilding stale v1 SQLite cache', () => {
    const repo = makeRepo();
    writeRepoFile(repo, 'assets/shaders/karst.gdshader', 'shader_type spatial;\n');
    writeRepoFile(repo, 'src/auth/index.ts', 'export const auth = 1;\n');
    writeRepoFile(repo, 'src/router/mod.rs', 'pub fn route() {}\n');
    writeRepoFile(repo, 'index.ts', 'export const root = 1;\n');

    saveKnowledgeCard({
      repoRoot: repo, id: 'shader-card', title: 'Karst Shader', kind: 'convention',
      anchors: ['assets/shaders/karst.gdshader'], body: 'Depth precision.',
    });
    saveKnowledgeCard({
      repoRoot: repo, id: 'barrel-card', title: 'Barrel Rule', kind: 'convention',
      anchors: ['src/auth/index.ts', 'src/router/mod.rs', 'index.ts'], body: 'Barrel notes.',
    });

    // Inject stale v1 cache payload and verify v2 rebuilds automatically
    withStateDb(repo, (db) => {
      db.setCache(KNOWLEDGE_INDEX_CACHE_KEY, JSON.stringify({
        schemaVersion: 'crucible-knowledge-index-v1',
        knowledgeDir: 'docs/knowledge',
        fingerprint: 'stale-v1',
        updatedAt: '2026-01-01T00:00:00.000Z',
        entries: [],
      }), '2026-01-01T00:00:00.000Z');
    });

    const rebuilt = searchKnowledgeCards({ repoRoot: repo, query: 'karst' });
    expect(rebuilt.cacheHit).toBe(false);
    expect(rebuilt.hits.map((h) => h.card.id)).toEqual(['shader-card']);

    const cached = searchKnowledgeCards({ repoRoot: repo, query: 'karst' });
    expect(cached.cacheHit).toBe(true);

    const storedVersion = withStateDb(repo, (db) => JSON.parse(db.getCache(KNOWLEDGE_INDEX_CACHE_KEY) ?? '{}').schemaVersion);
    expect(storedVersion).toBe(KNOWLEDGE_INDEX_SCHEMA_VERSION);
    expect(KNOWLEDGE_INDEX_SCHEMA_VERSION).toBe('crucible-knowledge-index-v2');

    // Generic path/extension tokens yield zero anchor hits; barrel stems resolve leaf parent dirs
    for (const noise of ['gdshader', 'assets', 'src', 'simulation']) {
      expect(searchKnowledgeCards({ repoRoot: repo, query: noise }).hits).toEqual([]);
    }
    expect(searchKnowledgeCards({ repoRoot: repo, query: 'auth' }).hits.map((h) => h.card.id)).toEqual(['barrel-card']);
    expect(searchKnowledgeCards({ repoRoot: repo, query: 'router' }).hits.map((h) => h.card.id)).toEqual(['barrel-card']);
  });

  it('filters prose stopwords during search while keeping stopword-only fallback and tokenizeKnowledgeText intact', () => {
    expect(tokenizeKnowledgeText('of and to so')).toEqual(['and', 'of', 'so', 'to']);

    const repo = makeRepo();
    saveKnowledgeCard({
      repoRoot: repo, id: 'prose-only', title: 'General Checklist', kind: 'convention',
      body: 'Rules of thumb and steps to verify so nothing breaks.',
    });

    expect(searchKnowledgeCards({ repoRoot: repo, query: 'of and to so karst' }).hits).toEqual([]);
    const fallback = searchKnowledgeCards({ repoRoot: repo, query: 'of and to so' });
    expect(fallback.hits.map((h) => h.card.id)).toEqual(['prose-only']);
  });

  it('caps directory sibling bonus at 40 per card and enforces multi-subsystem and minScore filtering', () => {
    const repo = makeRepo();
    const files = ['src/auth/a.ts', 'src/auth/b.ts', 'src/auth/c.ts', 'src/auth/d.ts', 'src/auth/e.ts'];
    for (const f of files) writeRepoFile(repo, f, 'export const x = 1;\n');

    saveKnowledgeCard({
      repoRoot: repo, id: 'sibling-card', title: 'Sibling', kind: 'convention',
      subsystem: 'auth', anchors: ['src/auth/e.ts'], body: 'Sibling guidance.',
    });
    saveKnowledgeCard({
      repoRoot: repo, id: 'exact-card', title: 'Exact', kind: 'convention',
      subsystem: 'billing', anchors: ['src/auth/a.ts'], body: 'Exact guidance.',
    });
    saveKnowledgeCard({
      repoRoot: repo, id: 'unscoped-card', title: 'Global Rule', kind: 'convention',
      body: 'Global guidance for auth.',
    });

    const ranked = searchKnowledgeCards({ repoRoot: repo, paths: files.slice(0, 4) });
    expect(ranked.hits.map((h) => [h.card.id, h.score])).toEqual([
      ['exact-card', 140],
      ['sibling-card', 40],
    ]);

    // Multi-subsystem scoping retains subsystem matches, unscoped (when enabled), and exact-anchor (when enabled)
    const multi = searchKnowledgeCards({
      repoRoot: repo,
      query: 'guidance',
      paths: ['src/auth/a.ts'],
      subsystems: ['auth'],
      allowUnscopedSubsystem: true,
      allowExactAnchorMatch: true,
    });
    expect(multi.hits.map((h) => h.card.id)).toEqual(['exact-card', 'sibling-card', 'unscoped-card']);

    // minScore filters out low-scoring body-only matches
    const strictMin = searchKnowledgeCards({
      repoRoot: repo,
      query: 'guidance',
      subsystems: ['auth'],
      allowUnscopedSubsystem: true,
      minScore: DEFAULT_FORGE_KNOWLEDGE_MIN_SCORE,
    });
    expect(strictMin.hits).toEqual([]);

    // Singular subsystem remains strict
    const singular = searchKnowledgeCards({ repoRoot: repo, query: 'guidance', subsystem: 'auth' });
    expect(singular.hits.map((h) => h.card.id)).toEqual(['sibling-card']);
  });
});
