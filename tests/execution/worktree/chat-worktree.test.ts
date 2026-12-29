import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  deriveChatWorktreeSlug,
  discardChatWorktree,
  ensureChatWorktree,
  getChatWorktreeStatus,
  mergeChatWorktreeToMain,
  syncChatWorktreeFromMain,
} from '../../../src/execution/worktree/chat-worktree.js';
import { withStateDb } from '../../../src/infrastructure/database/state-db.js';
import type { VerificationResult } from '../../../src/types.js';
import { removeWorktreeSafely } from '../../../src/execution/worktree/worktree.js';

const tempRepos: string[] = [];

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function makeGitRepo(): { repo: string; markerPath: string } {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'crucible-chat-wt-'));
  tempRepos.push(repo);
  git(repo, ['init', '-b', 'main']);
  git(repo, ['config', 'user.email', 'test@crucible.local']);
  git(repo, ['config', 'user.name', 'Crucible Test']);
  git(repo, ['config', 'commit.gpgsign', 'false']);
  git(repo, ['config', 'core.autocrlf', 'false']);
  fs.writeFileSync(path.join(repo, '.gitignore'), 'node_modules/\n.crucible-runtime/\n', 'utf8');
  fs.writeFileSync(path.join(repo, 'app.txt'), 'line1\nline2\n', 'utf8');
  fs.writeFileSync(path.join(repo, 'crucible.config.json'), JSON.stringify({
    schemaVersion: 'crucible-config-v1',
    maxProductionLines: 0,
    maxTaskNetLines: 0,
    evaluatorTimeoutMs: 30000,
    verifyCommands: [],
  }), 'utf8');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-m', 'init main']);

  // Seed fake root node_modules to verify junction sharing and non-destructive cleanup.
  const modsDir = path.join(repo, 'node_modules', 'fake-pkg');
  fs.mkdirSync(modsDir, { recursive: true });
  const markerPath = path.join(modsDir, 'keep.txt');
  fs.writeFileSync(markerPath, 'must-survive', 'utf8');
  return { repo, markerPath };
}

const okVerify = async (targetDir: string): Promise<VerificationResult> => ({
  targetDir,
  passed: true,
  productionFiles: 1,
  productionLines: 1,
  maxProductionLines: 0,
  steps: [{ step: 'test', passed: true, durationMs: 1, detail: 'ok' }],
});

const failVerify = async (targetDir: string): Promise<VerificationResult> => ({
  targetDir,
  passed: false,
  productionFiles: 1,
  productionLines: 1,
  maxProductionLines: 0,
  steps: [{ step: 'test', passed: false, durationMs: 1, detail: 'unit assertion failed' }],
});

afterEach(async () => {
  while (tempRepos.length > 0) {
    const repo = tempRepos.pop()!;
    const wtRoot = path.join(repo, '.crucible-runtime', 'worktrees');
    if (fs.existsSync(wtRoot)) {
      for (const name of fs.readdirSync(wtRoot)) {
        await removeWorktreeSafely(repo, path.join(wtRoot, name)).catch(() => {});
      }
    }
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

describe('1-session-1-worktree lifecycle (src/execution/worktree/chat-worktree.ts)', () => {
  it('derives deterministic chat-<id> slugs and creates/reuses worktrees with node_modules junction', async () => {
    expect(deriveChatWorktreeSlug('s-098ce291')).toBe('chat-s-098ce291');
    expect(deriveChatWorktreeSlug('chat-abc_123')).toBe('chat-abc-123');

    const { repo, markerPath } = makeGitRepo();
    const first = await ensureChatWorktree({ repoRoot: repo, sessionId: 's-098ce291' });
    expect(first.created).toBe(true);
    expect(first.slug).toBe('chat-s-098ce291');
    expect(first.branchName).toBe('crucible/chat-s-098ce291');
    expect(fs.existsSync(path.join(first.worktreePath, '.git'))).toBe(true);
    expect(fs.existsSync(path.join(first.worktreePath, 'node_modules', 'fake-pkg', 'keep.txt'))).toBe(true);
    expect(first.status.hasChanges).toBe(false);

    const second = await ensureChatWorktree({ repoRoot: repo, sessionId: 's-098ce291' });
    expect(second.created).toBe(false);
    expect(second.worktreePath).toBe(first.worktreePath);

    await discardChatWorktree({ repoRoot: repo, sessionId: 's-098ce291' });
    expect(fs.existsSync(first.worktreePath)).toBe(false);
    expect(fs.existsSync(markerPath)).toBe(true);
    expect(git(repo, ['branch', '--list', 'crucible/chat-s-098ce291'])).toBe('');
  });

  it('tracks dirty, ahead, and behindMain counts and syncs cleanly with uncommitted/untracked edits', async () => {
    const { repo } = makeGitRepo();
    const init = await ensureChatWorktree({ repoRoot: repo, sessionId: 's-sync' });
    const wt = init.worktreePath;

    // Modify and add untracked file inside worktree (no commit)
    fs.writeFileSync(path.join(wt, 'app.txt'), 'line1\nline2\nwt-edit\n', 'utf8');
    fs.writeFileSync(path.join(wt, 'untracked.txt'), 'draft\n', 'utf8');

    // Advance main on a disjoint file
    fs.writeFileSync(path.join(repo, 'other.txt'), 'from-main\n', 'utf8');
    git(repo, ['add', 'other.txt']);
    git(repo, ['commit', '-m', 'advance main']);

    const before = await getChatWorktreeStatus({ repoRoot: repo, sessionId: 's-sync' });
    expect(before.dirtyCount).toBe(2);
    expect(before.aheadCount).toBe(0);
    expect(before.behindMainCount).toBe(1);
    expect(before.hasChanges).toBe(true);

    const synced = await syncChatWorktreeFromMain({ repoRoot: repo, sessionId: 's-sync' });
    expect(synced.ok).toBe(true);
    expect(synced.synced).toBe(true);
    expect(synced.conflicted).toBe(false);
    expect(synced.status.behindMainCount).toBe(0);
    expect(fs.existsSync(path.join(wt, 'other.txt'))).toBe(true);
    expect(fs.readFileSync(path.join(wt, 'app.txt'), 'utf8')).toContain('wt-edit');
    expect(fs.readFileSync(path.join(wt, 'untracked.txt'), 'utf8')).toContain('draft');

    // Second sync is a clean no-op
    const noop = await syncChatWorktreeFromMain({ repoRoot: repo, sessionId: 's-sync' });
    expect(noop.ok).toBe(true);
    expect(noop.alreadyUpToDate).toBe(true);
  });

  it('reports a rejected rebase hook as a Git error and restores local edits', async () => {
    const { repo } = makeGitRepo();
    const sessionId = 's-hook';
    const { worktreePath: wt } = await ensureChatWorktree({ repoRoot: repo, sessionId });
    fs.writeFileSync(path.join(wt, 'app.txt'), 'worker\n');
    git(wt, ['commit', '-am', 'worker change']);
    git(repo, ['commit', '--allow-empty', '-m', 'advance main']);
    const hooks = path.join(repo, '.git', 'hooks');
    fs.mkdirSync(hooks, { recursive: true });
    git(repo, ['config', 'core.hooksPath', hooks.replace(/\\/g, '/')]);
    fs.writeFileSync(path.join(hooks, 'pre-rebase'), '#!/bin/sh\necho "policy rejected" >&2\nexit 1\n', { mode: 0o755 });
    fs.writeFileSync(path.join(wt, 'local.txt'), 'preserve');
    const sync = await syncChatWorktreeFromMain({ repoRoot: repo, sessionId });
    expect(sync).toMatchObject({ ok: false, conflicted: false, conflictFiles: [] });
    expect(sync.error).toMatch(/^Rebase failed[\s\S]*policy rejected/);
    expect(fs.readFileSync(path.join(wt, 'local.txt'), 'utf8')).toBe('preserve');
    const merge = await mergeChatWorktreeToMain({ repoRoot: repo, sessionId, verifyFn: okVerify });
    expect(merge).toMatchObject({ ok: false, phase: 'rebase-failed', conflictFiles: [] });
  });

  it('keeps branch intact and reports conflictFiles when sync hits rebase conflicts', async () => {
    const { repo } = makeGitRepo();
    const init = await ensureChatWorktree({ repoRoot: repo, sessionId: 's-conflict' });
    const wt = init.worktreePath;

    // Worktree commit touches app.txt
    fs.writeFileSync(path.join(wt, 'app.txt'), 'wt-version\n', 'utf8');
    git(wt, ['add', 'app.txt']);
    git(wt, ['commit', '-m', 'wt edit']);

    // Main touches the same line
    fs.writeFileSync(path.join(repo, 'app.txt'), 'main-version\n', 'utf8');
    git(repo, ['add', 'app.txt']);
    git(repo, ['commit', '-m', 'main edit']);

    const syncRes = await syncChatWorktreeFromMain({ repoRoot: repo, sessionId: 's-conflict' });
    expect(syncRes.ok).toBe(false);
    expect(syncRes.conflicted).toBe(true);
    expect(syncRes.conflictFiles).toContain('app.txt');
    // Must not leave detached HEAD
    expect(git(wt, ['rev-parse', '--abbrev-ref', 'HEAD'])).toBe('crucible/chat-s-conflict');
  });

  it('merges cleanly to local main after verify pass without touching root node_modules, and preserves worktree on verify failure or conflict', async () => {
    const { repo, markerPath } = makeGitRepo();
    const init = await ensureChatWorktree({ repoRoot: repo, sessionId: 's-merge' });
    const wt = init.worktreePath;

    fs.writeFileSync(path.join(wt, 'feature.txt'), 'ready\n', 'utf8');
    // Advance main on disjoint file so merge exercises rebase + verify + ff-only
    fs.writeFileSync(path.join(repo, 'main-only.txt'), 'm\n', 'utf8');
    git(repo, ['add', 'main-only.txt']);
    git(repo, ['commit', '-m', 'main advance']);

    // 1. Failed verify preserves worktree and branch
    const failed = await mergeChatWorktreeToMain({
      repoRoot: repo,
      sessionId: 's-merge',
      verifyFn: failVerify,
    });
    expect(failed.ok).toBe(false);
    expect(failed.merged).toBe(false);
    expect(failed.phase).toBe('verify-failed');
    expect(failed.failedSteps?.[0]?.step).toBe('test');
    expect(fs.existsSync(wt)).toBe(true);
    expect(fs.existsSync(path.join(repo, 'feature.txt'))).toBe(false);

    // 2. Passing verify rebases, fast-forwards local main, cleans up worktree & branch, keeps root node_modules
    const merged = await mergeChatWorktreeToMain({
      repoRoot: repo,
      sessionId: 's-merge',
      verifyFn: okVerify,
    });
    expect(merged.ok).toBe(true);
    expect(merged.merged).toBe(true);
    expect(merged.mergedCommitSha).toBeTruthy();
    expect(fs.readFileSync(path.join(repo, 'feature.txt'), 'utf8')).toBe('ready\n');
    expect(fs.existsSync(wt)).toBe(false);
    expect(git(repo, ['branch', '--list', 'crucible/chat-s-merge'])).toBe('');
    expect(fs.existsSync(markerPath)).toBe(true);
  });

  it('preserves worktree and reports rebase-conflict when merge conflicts with main', async () => {
    const { repo } = makeGitRepo();
    const init = await ensureChatWorktree({ repoRoot: repo, sessionId: 's-merge-conflict' });
    const wt = init.worktreePath;

    fs.writeFileSync(path.join(wt, 'app.txt'), 'wt-conflict\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'app.txt'), 'main-conflict\n', 'utf8');
    git(repo, ['add', 'app.txt']);
    git(repo, ['commit', '-m', 'main conflict']);

    const res = await mergeChatWorktreeToMain({
      repoRoot: repo,
      sessionId: 's-merge-conflict',
      verifyFn: okVerify,
    });
    expect(res.ok).toBe(false);
    expect(res.merged).toBe(false);
    expect(res.phase).toBe('rebase-conflict');
    expect(res.conflictFiles).toContain('app.txt');
    expect(fs.existsSync(wt)).toBe(true);
    expect(git(wt, ['rev-parse', '--abbrev-ref', 'HEAD'])).toBe('crucible/chat-s-merge-conflict');
  });

  it('cleans up child work orders, orchestrator items, task_status, RUNNING spans, and open alerts on discardChatWorktree', async () => {
    const { repo } = makeGitRepo();
    const sessionId = 's-del-cleanup';
    withStateDb(repo, (db) => {
      db.upsertWorkOrder({
        id: 'child-task-1',
        revision: 1,
        title: 'Child Task',
        purpose: 'Owned by deleted session',
        acceptanceCriteria: ['done'],
        domainIds: ['core'],
        publicContracts: [],
        dependsOn: [],
        nonGoals: [],
        status: 'ACTIVE',
        rulingRef: null,
        baselineHash: 'h1',
        physicalScopeGlobs: ['src/child.ts'],
        complexity: 'simple',
        attachmentIds: [],
        sessionId,
        createdAt: '2026-12-24T01:00:00.000Z',
        updatedAt: '2026-12-24T01:00:00.000Z',
      });
      db.upsertOrchestratorItem({
        id: 'orch-child-1',
        slug: 'child-task-1',
        title: 'Child Task',
        requestText: 'req',
        sourceChatId: sessionId,
        complexity: 'simple',
        stage: 'VERIFY_FAILED',
        scopeGlobs: ['src/child.ts'],
        dependsOn: [],
        gatePolicy: { designApproval: 'auto', mergeApproval: 'manual' },
        priority: 1,
        activeSessionId: null,
        specPath: null,
        blockedReason: 'failed',
        createdAt: '2026-12-24T01:00:00.000Z',
        updatedAt: '2026-12-24T01:00:00.000Z',
      });
      db.upsertTaskStatus({
        slug: 'child-task-1',
        phase: 'REVIEW_ACTION_NEEDED',
        headSha: null,
        verifiedSha: null,
        verifyPassed: false,
        verifyAttempts: 1,
        note: 'stale',
        updatedAt: '2026-12-24T01:00:00.000Z',
      });
      db.insertExecutionSpan({
        spanId: 'span-child-run',
        chatSessionId: null,
        workOrderId: 'child-task-1',
        revision: 1,
        parentSpanId: null,
        actor: 'Q',
        stage: 'review_diff',
        status: 'RUNNING',
        startedAt: '2026-12-24T01:00:00.000Z',
        endedAt: null,
        durationMs: null,
        inputTokens: 0,
        cachedTokens: 0,
        outputTokens: 0,
        costJpy: 0,
        attemptNo: 1,
        model: 'm',
        detailSummary: 'running',
      });
      db.upsertProtocolMessage({
        id: 'pm-shared', kind: 'product_quality_alert', workOrderId: 'child-task-1',
        revision: 1, baselineHash: 'h1', headSha: null, status: 'OPEN',
        payloadJson: JSON.stringify({affectedWorkOrders:['child-task-1','outside-task']}),
        createdAt: '2026-12-23T01:00:00.000Z', updatedAt: '2026-12-23T01:00:00.000Z',
      });
      db.upsertProtocolMessage({
        id: 'pm-child-open',
        kind: 'product_quality_alert',
        workOrderId: 'child-task-1',
        revision: 1,
        baselineHash: null,
        headSha: null,
        status: 'open',
        payloadJson: '{}',
        createdAt: '2026-12-24T01:00:00.000Z',
        updatedAt: '2026-12-24T01:00:00.000Z',
      });
    });

    await discardChatWorktree({ repoRoot: repo, sessionId });

    withStateDb(repo, (db) => {
      expect(db.getWorkOrder('child-task-1')?.status).toBe('CANCELLED');
      expect(db.getOrchestratorItemBySlug('child-task-1')?.stage).toBe('DISCARDED');
      expect(db.getTaskStatus('child-task-1')).toBeNull();
      const spans = db.listExecutionSpans({ workOrderId: 'child-task-1' });
      expect(spans).toHaveLength(1);
      expect(spans[0]?.status).toBe('HALTED');
      expect(spans[0]?.endedAt).toBeTruthy();
      const msgs = db.listProtocolMessages({ workOrderId: 'child-task-1' });
      expect(msgs.find(m => m.id === 'pm-child-open')?.status).toBe('cancelled');
      expect(db.getProtocolMessage('pm-shared')?.status).toBe('OPEN');
    }, { readonly: true });
  });
});
