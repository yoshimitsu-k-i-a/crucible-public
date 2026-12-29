import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG } from '../../../src/config.js';
import { buildSubsystemsBoardSnapshot, computeSubsystemsBoardSignature } from '../../../src/verification/evidence/subsystem-evidence.js';
import type { CrucibleConfig, VerifyEvidenceReceipt } from '../../../src/types.js';
import { acceptWorktree, startWorktree, verifyWorktreeTask } from '../../../src/execution/worktree/worktree.js';

const tempDirs: string[] = [];
const GIT_ID = ['-c', 'core.autocrlf=false', '-c', 'user.name=Verify Tester', '-c', 'user.email=verify@crucible.local'];

function makeTempDir(prefix = 'crucible-ve-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeRepoFile(root: string, rel: string, body: string | Buffer): void {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, body);
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim();
}

function detachLinks(dir: string): void {
  if (!fs.existsSync(dir)) return;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isSymbolicLink()) try { fs.unlinkSync(full); } catch { try { fs.rmdirSync(full); } catch { /* ignore */ } }
    else if (e.isDirectory()) detachLinks(full);
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    detachLinks(dir);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

describe('subsystem verify evidence ingestion & freshness', () => {
  function initSampleRepo(): { repo: string; head1: string } {
    const repo = makeTempDir();
    git(repo, ['init', '-b', 'main']);
    git(repo, ['config', 'user.name', 'Verify Tester']);
    git(repo, ['config', 'user.email', 'verify@crucible.local']);
    writeRepoFile(repo, '.gitignore', '.crucible-runtime/\n');
    writeRepoFile(repo, 'crucible.config.json', JSON.stringify({
      subsystems: [
        { id: 'auth-core', globs: ['src/auth/**'], evidenceGlobs: ['shots/**'] },
        { id: 'api-core', globs: ['src/api/**'] },
        { id: 'ui-core', globs: ['src/ui/**'] },
      ],
    }, null, 2));
    writeRepoFile(repo, 'src/auth/login.ts', 'export const login = () => true;\n');
    writeRepoFile(repo, 'src/api/routes.ts', 'export const routes = [];\n');
    writeRepoFile(repo, 'src/ui/view.ts', 'export const view = () => "ok";\n');
    writeRepoFile(repo, 'src/unrelated/misc.ts', 'export const misc = 1;\n');
    git(repo, ['-c', 'core.autocrlf=false', 'add', '-A']);
    git(repo, [...GIT_ID, 'commit', '-m', 'init']);
    return { repo, head1: git(repo, ['rev-parse', 'HEAD']) };
  }

  it('ingests verify receipts, supersedes workspace-evidence, links by changedFiles/specTargets, and tracks staleness', () => {
    const { repo, head1 } = initSampleRepo();

    writeRepoFile(repo, 'shots/ws.png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]));
    const futureTs = new Date(Date.now() + 60_000);
    fs.utimesSync(path.join(repo, 'shots/ws.png'), futureTs, futureTs);

    const sigBefore = computeSubsystemsBoardSignature(repo);

    const passingReceipt: VerifyEvidenceReceipt = {
      schemaVersion: 'crucible-verify-evidence-v1',
      slug: 'task-auth',
      timestamp: '2026-12-01T10:00:00.000Z',
      commitSha: head1,
      passed: true,
      accepted: true,
      changedFiles: ['src/auth/login.ts'],
      steps: [
        { step: 'build', passed: true, durationMs: 120 },
        { step: 'test', passed: true, durationMs: 0, skipped: true },
        { step: 'typecheck', passed: true, durationMs: 80 },
      ],
    };
    writeRepoFile(repo, '.crucible-runtime/verify-evidence/task-auth.json', JSON.stringify(passingReceipt));
    writeRepoFile(repo, '.crucible-runtime/verify-evidence/broken.json', '{not-json');
    writeRepoFile(repo, '.crucible-runtime/verify-evidence/wrong-slug.json', JSON.stringify({ ...passingReceipt, slug: 'other' }));

    writeRepoFile(repo, '.crucible-runtime/verify-evidence/task-api.json', JSON.stringify({
      schemaVersion: 'crucible-verify-evidence-v1',
      slug: 'task-api',
      timestamp: '2026-12-01T11:00:00.000Z',
      commitSha: head1,
      passed: true,
      changedFiles: ['src/api/routes.ts'],
      steps: [{ step: 'build', passed: true, durationMs: 40 }],
    } satisfies VerifyEvidenceReceipt));
    writeRepoFile(repo, 'specs/task-ui.md', '# UI\n\n## Target Scope\n- `src/ui/view.ts`\n');
    writeRepoFile(repo, '.crucible-runtime/verify-evidence/task-ui.json', JSON.stringify({
      schemaVersion: 'crucible-verify-evidence-v1',
      slug: 'task-ui',
      timestamp: '2026-12-01T12:00:00.000Z',
      commitSha: head1,
      passed: false,
      changedFiles: [],
      steps: [
        { step: 'build', passed: true, durationMs: 30 },
        { step: 'test', passed: false, durationMs: 90 },
      ],
    } satisfies VerifyEvidenceReceipt));

    expect(computeSubsystemsBoardSignature(repo)).not.toBe(sigBefore);

    let snap = buildSubsystemsBoardSnapshot(repo);
    const auth = snap.subsystems.find((s) => s.id === 'auth-core')!;
    expect(auth).toMatchObject({ freshness: 'fresh', latestVerdict: 'pass', health: 'healthy', commitsSinceEvidence: 0 });
    expect(auth.latestEvidence).toMatchObject({
      id: 'verify:task-auth', source: 'verify', commitSha: head1, verdict: 'pass',
      checksPassed: 2, checksTotal: 2, blockingFailures: 0,
      summary: 'Accept verify: task-auth (2/2 steps)',
    });
    expect(auth.recentEvidence.map((r) => r.id)).toEqual(['verify:task-auth', 'workspace-evidence']);

    expect(snap.subsystems.find((s) => s.id === 'api-core')).toMatchObject({ freshness: 'fresh', health: 'healthy' });
    expect(snap.subsystems.find((s) => s.id === 'ui-core')).toMatchObject({
      latestVerdict: 'fail', health: 'failing',
      latestEvidence: expect.objectContaining({ id: 'verify:task-ui', checksPassed: 1, checksTotal: 2, blockingFailures: 1 }),
    });

    writeRepoFile(repo, 'src/unrelated/misc.ts', 'export const misc = 2;\n');
    git(repo, ['-c', 'core.autocrlf=false', 'add', 'src/unrelated/misc.ts']);
    git(repo, [...GIT_ID, 'commit', '-m', 'unrelated change']);
    snap = buildSubsystemsBoardSnapshot(repo);
    expect(snap.subsystems.find((s) => s.id === 'auth-core')).toMatchObject({ freshness: 'fresh', health: 'healthy' });

    writeRepoFile(repo, 'src/auth/login.ts', 'export const login = () => false;\n');
    git(repo, ['-c', 'core.autocrlf=false', 'add', 'src/auth/login.ts']);
    git(repo, [...GIT_ID, 'commit', '-m', 'touch auth']);
    snap = buildSubsystemsBoardSnapshot(repo);
    expect(snap.subsystems.find((s) => s.id === 'auth-core')).toMatchObject({ freshness: 'stale', commitsSinceEvidence: 1, health: 'stale' });
  });

  it('ingests deterministicPassed trials as fallback and deduplicates against fresher runtime receipts', () => {
    const { repo, head1 } = initSampleRepo();
    writeRepoFile(repo, 'src/api/routes.ts', 'export const routes = ["v2"];\n');
    git(repo, ['-c', 'core.autocrlf=false', 'add', 'src/api/routes.ts']);
    git(repo, [...GIT_ID, 'commit', '-m', 'api v2']);
    const headApi = git(repo, ['rev-parse', 'HEAD']);

    writeRepoFile(repo, 'specs/trial-api.md', '# Trial API\n\n## Target Scope\n- `src/api/routes.ts`\n');
    writeRepoFile(repo, 'docs/trials/trial-api.json', JSON.stringify({
      schemaVersion: 'crucible-task-review-v1',
      slug: 'trial-api',
      candidateCommitSha: headApi,
      mergedCommitSha: headApi,
      deterministicPassed: true,
      updatedAt: '2026-12-01T10:00:00.000Z',
    }));
    writeRepoFile(repo, 'specs/trial-fail.md', '# Trial Fail\n\n## Target Scope\n- `src/ui/view.ts`\n');
    writeRepoFile(repo, 'docs/trials/trial-fail.json', JSON.stringify({
      schemaVersion: 'crucible-task-review-v1',
      slug: 'trial-fail',
      candidateCommitSha: head1,
      mergedCommitSha: head1,
      deterministicPassed: false,
      updatedAt: '2026-12-01T10:00:00.000Z',
    }));

    let snap = buildSubsystemsBoardSnapshot(repo);
    const api = snap.subsystems.find((s) => s.id === 'api-core')!;
    expect(api).toMatchObject({ freshness: 'fresh', latestVerdict: 'pass', health: 'healthy' });
    expect(api.latestEvidence).toMatchObject({
      id: 'verify:trial-api', source: 'verify', commitSha: headApi, checksPassed: 1, checksTotal: 1,
    });
    expect(snap.subsystems.find((s) => s.id === 'ui-core')).toMatchObject({ freshness: 'missing', health: 'missing' });

    writeRepoFile(repo, '.crucible-runtime/verify-evidence/trial-api.json', JSON.stringify({
      schemaVersion: 'crucible-verify-evidence-v1',
      slug: 'trial-api',
      timestamp: '2026-12-01T12:00:00.000Z',
      commitSha: headApi,
      passed: true,
      accepted: true,
      changedFiles: ['src/api/routes.ts'],
      steps: [
        { step: 'build', passed: true, durationMs: 25 },
        { step: 'test', passed: true, durationMs: 50 },
      ],
    } satisfies VerifyEvidenceReceipt));
    snap = buildSubsystemsBoardSnapshot(repo);
    const dedupedApi = snap.subsystems.find((s) => s.id === 'api-core')!;
    expect(dedupedApi.recentEvidence.filter((r) => r.id === 'verify:trial-api')).toHaveLength(1);
    expect(dedupedApi.latestEvidence).toMatchObject({ checksPassed: 2, checksTotal: 2 });
  });
});

describe('worktree verify & accept receipt lifecycle', () => {
  it('writes verify receipt on verifyWorktreeTask, updates on acceptWorktree, and stays fail-safe on I/O errors', async () => {
    const repo = makeTempDir();
    git(repo, ['init', '-b', 'main']);
    git(repo, ['config', 'user.name', 'Verify Tester']);
    git(repo, ['config', 'user.email', 'verify@crucible.local']);
    const cfg: CrucibleConfig = {
      ...DEFAULT_CONFIG,
      maxProductionLines: 0,
      writeGuard: { mode: 'off' },
      verifyCommands: [{ name: 'fast-check', command: 'node -e "process.exit(0)"', tier: 'fast' }],
      subsystems: [{ id: 'core-mod', globs: ['src/**'] }],
    };
    writeRepoFile(repo, '.gitignore', '.crucible-runtime/\n');
    writeRepoFile(repo, 'crucible.config.json', JSON.stringify(cfg, null, 2));
    writeRepoFile(repo, 'src/app.ts', 'export const v = 1;\n');
    git(repo, ['-c', 'core.autocrlf=false', 'add', '-A']);
    git(repo, [...GIT_ID, 'commit', '-m', 'base commit']);

    writeRepoFile(repo, 'specs/feat-alpha.md', [
      '# Specification: feat-alpha',
      '',
      '## Target Scope',
      '- `src/app.ts`',
    ].join('\n'));
    git(repo, ['-c', 'core.autocrlf=false', 'add', 'specs/feat-alpha.md']);
    git(repo, [...GIT_ID, 'commit', '-m', 'add spec']);

    const started = await startWorktree({ repoRoot: repo, slug: 'feat-alpha', baseRef: 'main', config: cfg });
    writeRepoFile(started.worktreePath, 'src/app.ts', 'export const v = 2;\n');
    git(started.worktreePath, ['-c', 'core.autocrlf=false', 'add', 'src/app.ts']);
    git(started.worktreePath, [...GIT_ID, 'commit', '-m', 'update app']);
    const wtHead = git(started.worktreePath, ['rev-parse', 'HEAD']);

    const vRes = await verifyWorktreeTask({ repoRoot: repo, slug: 'feat-alpha', config: cfg, tier: 'full' });
    expect(vRes.passed).toBe(true);

    const receiptAbs = path.join(repo, '.crucible-runtime', 'verify-evidence', 'feat-alpha.json');
    const verifiedReceipt = JSON.parse(fs.readFileSync(receiptAbs, 'utf8')) as VerifyEvidenceReceipt;
    expect(verifiedReceipt).toMatchObject({
      schemaVersion: 'crucible-verify-evidence-v1',
      slug: 'feat-alpha',
      commitSha: wtHead,
      passed: true,
      changedFiles: ['src/app.ts'],
    });
    expect(verifiedReceipt.steps.some((s) => s.step === 'fast-check' && s.passed)).toBe(true);

    const accepted = await acceptWorktree({ repoRoot: repo, slug: 'feat-alpha' });
    const acceptedReceipt = JSON.parse(fs.readFileSync(receiptAbs, 'utf8')) as VerifyEvidenceReceipt;
    expect(acceptedReceipt).toMatchObject({
      schemaVersion: 'crucible-verify-evidence-v1',
      slug: 'feat-alpha',
      commitSha: accepted.mergedCommitSha,
      passed: true,
      accepted: true,
      changedFiles: ['src/app.ts'],
    });
    expect(acceptedReceipt.steps.some((s) => s.step === 'fast-check' && s.passed)).toBe(true);

    const board = buildSubsystemsBoardSnapshot(repo, { config: cfg });
    expect(board.subsystems.find((s) => s.id === 'core-mod')).toMatchObject({
      freshness: 'fresh',
      latestVerdict: 'pass',
      health: 'healthy',
      latestEvidence: expect.objectContaining({ source: 'verify', commitSha: accepted.mergedCommitSha }),
    });

    const failRepo = makeTempDir();
    git(failRepo, ['init', '-b', 'main']);
    git(failRepo, ['config', 'user.name', 'Verify Tester']);
    git(failRepo, ['config', 'user.email', 'verify@crucible.local']);
    writeRepoFile(failRepo, '.gitignore', '.crucible-runtime/\n');
    writeRepoFile(failRepo, 'crucible.config.json', JSON.stringify(cfg, null, 2));
    writeRepoFile(failRepo, 'src/app.ts', 'export const x = 1;\n');
    writeRepoFile(failRepo, 'specs/io-err.md', '# Spec\n## Target Scope\n- `src/app.ts`\n');
    git(failRepo, ['-c', 'core.autocrlf=false', 'add', '-A']);
    git(failRepo, [...GIT_ID, 'commit', '-m', 'init']);
    const failWt = await startWorktree({ repoRoot: failRepo, slug: 'io-err', baseRef: 'main', config: cfg });
    writeRepoFile(failWt.worktreePath, 'src/app.ts', 'export const x = 2;\n');
    git(failWt.worktreePath, ['-c', 'core.autocrlf=false', 'add', 'src/app.ts']);
    git(failWt.worktreePath, [...GIT_ID, 'commit', '-m', 'edit']);
    writeRepoFile(failRepo, '.crucible-runtime/verify-evidence', 'blocker-file');
    const ioRes = await verifyWorktreeTask({ repoRoot: failRepo, slug: 'io-err', config: cfg, tier: 'full' });
    expect(ioRes.passed).toBe(true);
  });
});
