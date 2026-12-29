import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runConsultationPreflight } from '../../../vscode-extension/src/chat/chat-preflight.js';
import { buildConsultationPrompt, createSession, renameSession } from '../../../vscode-extension/src/chat/chat-store.js';
import { ChatViewProvider } from '../../../vscode-extension/src/chat/chat-view.js';
import type { VscodeApi } from '../../../vscode-extension/src/shared/vscode-api.js';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'crucible-preflight-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFiles(root: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
}

function makeMinimalVscode(repoRoot: string): VscodeApi {
  const noopDisposable = { dispose() {} };
  const uriFile = (fsPath: string) => ({ fsPath, toString: () => `file://${fsPath.replace(/\\/g, '/')}` });
  return {
    StatusBarAlignment: { Left: 1, Right: 2 },
    Uri: { file: uriFile },
    window: {
      terminals: [],
      createStatusBarItem: () => ({ text: '', show() {}, dispose() {} }),
      createTerminal: (opts) => ({ name: opts.name, show() {}, sendText() {} }),
      showQuickPick: async () => undefined,
      showInputBox: async () => undefined,
      showInformationMessage: async () => undefined,
      showWarningMessage: async () => undefined,
      showErrorMessage: async () => undefined,
      showTextDocument: async () => undefined,
    },
    workspace: {
      workspaceFolders: [{ uri: uriFile(repoRoot), name: 'repo' }],
      getConfiguration: () => ({
        get: <T>(key: string, defaultValue?: T): T | undefined => {
          if (key === 'coordinatorIsolation' || key === 'singleCoordinatorChat') return false as T;
          if (key === 'vibeChatAutoIntake') return false as T;
          return defaultValue;
        },
      }),
      createFileSystemWatcher: () => ({
        onDidCreate: () => noopDisposable,
        onDidChange: () => noopDisposable,
        onDidDelete: () => noopDisposable,
        dispose() {},
      }),
    },
    commands: {
      registerCommand: () => noopDisposable,
      executeCommand: async <T = unknown>() => undefined as T,
    },
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

describe('runConsultationPreflight', () => {
  it('returns empty findings and section on a clean workspace and preserves resumed prompt byte-for-byte', () => {
    const repo = makeTempDir();
    writeFiles(repo, { 'src/app.ts': 'export const ok = 1;\n' });

    const res = runConsultationPreflight(repo, {
      isFreshBackend: true,
      userMessage: 'Check `src/app.ts` please',
      execGit: () => '',
    });

    expect(res.findings).toEqual([]);
    expect(res.section).toBe('');
    expect(res.truncatedByBudget).toBe(false);
    expect(res.degraded).toBe(false);
    expect(res.probeStates).toEqual([
      { probe: 'refs', state: 'ok' },
      { probe: 'worktrees', state: 'ok' },
      { probe: 'dirty-workspace', state: 'ok' },
      { probe: 'slow-verify', state: 'ok' },
    ]);
    expect(res.elapsedMs).toBeGreaterThanOrEqual(0);

    const resumedClean = runConsultationPreflight(repo, {
      isFreshBackend: false,
      userMessage: 'Check `src/app.ts` please',
      execGit: () => '',
    });
    expect(resumedClean.findings).toEqual([]);
    expect(resumedClean.section).toBe('');
    expect(resumedClean.degraded).toBe(false);
    expect(resumedClean.probeStates.every((p) => p.state === 'ok')).toBe(true);

    const sess = renameSession(repo, createSession(repo, 'Clean').id, 'Locked');
    for (const emptySection of [undefined, '', '   \n\t  ']) {
      expect(buildConsultationPrompt(repo, sess, 'Hello again', false, emptySection)).toBe('Hello again');
    }
  });

  it('detects dirty workspace changes while ignoring .crucible-runtime/ entries and fails open on git errors', () => {
    const repo = makeTempDir();
    const porcelain = [
      ' M .crucible-runtime/overview.md',
      '?? .crucible-runtime/state.db',
      ' M src/one.ts',
      'A  src/two.ts',
      'R  src/old.ts -> src/three.ts',
      '?? "src/four file.ts"',
      ' M tests/five.test.ts',
      ' M docs/six.md',
    ].join('\n');

    const res = runConsultationPreflight(repo, {
      isFreshBackend: false,
      userMessage: 'status?',
      execGit: () => porcelain,
    });

    expect(res.findings).toEqual([
      {
        kind: 'dirty-workspace',
        summary: 'Uncommitted workspace changes: 6 file(s) (src/one.ts, src/two.ts, src/three.ts, src/four file.ts, tests/five.test.ts, ...)',
      },
    ]);
    expect(res.section).toContain('## Deterministic Preflight Findings');
    expect(res.section).toContain('[dirty-workspace]');

    const runtimeOnly = runConsultationPreflight(repo, {
      isFreshBackend: false,
      userMessage: 'status?',
      execGit: () => ' M .crucible-runtime/crucible.db\n?? .crucible-runtime/chat-sessions/s1.json\n',
    });
    expect(runtimeOnly.findings).toEqual([]);

    const gitNull = runConsultationPreflight(repo, {
      isFreshBackend: false,
      userMessage: 'status? check src/missing-ref-first.ts',
      execGit: () => null,
    });
    expect(gitNull.degraded).toBe(true);
    expect(gitNull.probeStates.find((p) => p.probe === 'refs')).toEqual({ probe: 'refs', state: 'ok' });
    expect(gitNull.probeStates.find((p) => p.probe === 'dirty-workspace')).toEqual({
      probe: 'dirty-workspace',
      state: 'unknown',
      detail: 'git timeout/error',
    });
    expect(gitNull.findings).toEqual([
      { kind: 'missing-ref', summary: 'Referenced path not found: src/missing-ref-first.ts' },
      { kind: 'preflight-degraded', summary: 'Preflight degraded: dirty-workspace=unknown (git timeout/error)' },
    ]);
    expect(gitNull.section).toContain('[missing-ref]');
    expect(gitNull.section).toContain('[preflight-degraded]');

    const gitFail = runConsultationPreflight(repo, {
      isFreshBackend: false,
      userMessage: 'status?',
      execGit: () => { throw new Error('git failed'); },
    });
    expect(gitFail.degraded).toBe(true);
    expect(gitFail.probeStates.find((p) => p.probe === 'dirty-workspace')).toEqual({
      probe: 'dirty-workspace',
      state: 'unknown',
      detail: 'git failed',
    });
    expect(gitFail.findings).toEqual([
      { kind: 'preflight-degraded', summary: 'Preflight degraded: dirty-workspace=unknown (git failed)' },
    ]);
    expect(gitFail.section).toContain('[preflight-degraded]');
  });

  it.each<{
    name: string;
    trialJson: string;
    expectFailing: boolean;
    expectedSubstrings: string[];
  }>([
    {
      name: 'verify.passed false with failedStep',
      trialJson: JSON.stringify({ slug: 't-fail', status: 'IN_PROGRESS', verifyAttempts: 1, verify: { passed: false, failedStep: 'typecheck' } }),
      expectFailing: true,
      expectedSubstrings: ['trial "t-fail"', 'verifyAttempts: 1', 'failedStep: typecheck'],
    },
    {
      name: 'status FAILED',
      trialJson: JSON.stringify({ slug: 't-status', status: 'FAILED' }),
      expectFailing: true,
      expectedSubstrings: ['trial "t-status"', 'status: FAILED'],
    },
    {
      name: 'verifyAttempts >= 2',
      trialJson: JSON.stringify({ slug: 't-retries', status: 'PENDING', verifyAttempts: 2 }),
      expectFailing: true,
      expectedSubstrings: ['trial "t-retries"', 'verifyAttempts: 2'],
    },
    {
      name: 'blind.deferredQuota true',
      trialJson: JSON.stringify({ slug: 't-quota', status: 'PENDING', blind: { deferredQuota: true } }),
      expectFailing: true,
      expectedSubstrings: ['trial "t-quota"', 'deferredQuota: true'],
    },
    {
      name: 'crucible-trial-v1 pendingEvaluators',
      trialJson: JSON.stringify({
        schemaVersion: 'crucible-task-review-v1',
        slug: 't-pending-v1',
        mergedCommitSha: null,
        deterministicPassed: true,
        overallRecommendation: 'APPROVE',
        pendingEvaluators: ['codex'],
      }),
      expectFailing: true,
      expectedSubstrings: ['trial "t-pending-v1"'],
    },
    {
      name: 'merged historical crucible-trial-v1 is not flagged as failing',
      trialJson: JSON.stringify({
        schemaVersion: 'crucible-task-review-v1',
        slug: 't-merged',
        mergedCommitSha: 'abcdef1234567',
        deterministicPassed: true,
        overallRecommendation: 'FIX',
        canMerge: false,
        postMergeRegression: false,
        pendingEvaluators: [],
        evaluatorResults: [{ status: 'COMPLETED' }],
      }),
      expectFailing: false,
      expectedSubstrings: [],
    },
    {
      name: 'malformed JSON fails open',
      trialJson: '{not-valid-json',
      expectFailing: false,
      expectedSubstrings: [],
    },
  ])('worktree and trial detection: $name', ({ trialJson, expectFailing, expectedSubstrings }) => {
    const repo = makeTempDir();
    fs.mkdirSync(path.join(repo, '.crucible-runtime', 'worktrees', 'orphan-wt'), { recursive: true });
    fs.mkdirSync(path.join(repo, '.crucible-runtime', 'worktrees', 'known-wt'), { recursive: true });
    writeFiles(repo, {
      'docs/trials/known-wt.json': JSON.stringify({ slug: 'known-wt', status: 'READY' }),
      'docs/trials/target-trial.json': trialJson,
    });

    const res = runConsultationPreflight(repo, {
      isFreshBackend: false,
      userMessage: 'check worktrees',
      execGit: () => '',
    });

    const wtSummaries = res.findings.filter((f) => f.kind === 'active-worktree').map((f) => f.summary);
    expect(wtSummaries).toEqual([
      'worktree "known-wt" (status: READY)',
      'worktree "orphan-wt" (orphan: no status or trial record)',
    ]);

    const failFindings = res.findings.filter((f) => f.kind === 'failing-trial');
    if (expectFailing) {
      expect(failFindings).toHaveLength(1);
      for (const sub of expectedSubstrings) {
        expect(failFindings[0]!.summary).toContain(sub);
      }
    } else {
      expect(failFindings).toHaveLength(0);
    }
  });

  it.each<{
    name: string;
    statusJson?: string;
    trialJson?: string;
    expectedWorktree: string;
    expectFailing: boolean;
    expectedFailSubstrings?: string[];
  }>([
    {
      name: 'VERIFIED_READY status without trial file avoids orphan',
      statusJson: JSON.stringify({ slug: 'wt-task', phase: 'VERIFIED_READY', verifyPassed: true, verifyAttempts: 1 }),
      expectedWorktree: 'worktree "wt-task" (status: VERIFIED_READY)',
      expectFailing: false,
    },
    {
      name: 'WORKER_RUNNING status without trial file avoids orphan',
      statusJson: JSON.stringify({ slug: 'wt-task', phase: 'WORKER_RUNNING', verifyPassed: null, verifyAttempts: 0 }),
      expectedWorktree: 'worktree "wt-task" (status: WORKER_RUNNING)',
      expectFailing: false,
    },
    {
      name: 'VERIFY_FAILED status with failed verification step emits failing-trial',
      statusJson: JSON.stringify({
        slug: 'wt-task',
        phase: 'VERIFY_FAILED',
        verifyPassed: false,
        verifyAttempts: 1,
        verification: { passed: false, steps: [{ step: 'vitest', passed: false }] },
      }),
      expectedWorktree: 'worktree "wt-task" (status: VERIFY_FAILED)',
      expectFailing: true,
      expectedFailSubstrings: ['trial "wt-task"', 'status: VERIFY_FAILED', 'verifyAttempts: 1', 'failedStep: vitest'],
    },
    {
      name: 'verifyAttempts >= 2 in status emits failing-trial',
      statusJson: JSON.stringify({ slug: 'wt-task', phase: 'STARTED', verifyPassed: null, verifyAttempts: 2 }),
      expectedWorktree: 'worktree "wt-task" (status: STARTED)',
      expectFailing: true,
      expectedFailSubstrings: ['trial "wt-task"', 'verifyAttempts: 2'],
    },
    {
      name: 'status takes priority over trial while preserving deferredQuota',
      statusJson: JSON.stringify({ slug: 'wt-task', phase: 'VERIFIED_READY', verifyPassed: true, verifyAttempts: 1 }),
      trialJson: JSON.stringify({ slug: 'wt-task', status: 'PENDING', blind: { deferredQuota: true } }),
      expectedWorktree: 'worktree "wt-task" (status: VERIFIED_READY)',
      expectFailing: true,
      expectedFailSubstrings: ['trial "wt-task"', 'status: VERIFIED_READY', 'deferredQuota: true'],
    },
    {
      name: 'no status and no trial reports orphan',
      expectedWorktree: 'worktree "wt-task" (orphan: no status or trial record)',
      expectFailing: false,
    },
  ])('status-first worktree resolution: $name', ({ statusJson, trialJson, expectedWorktree, expectFailing, expectedFailSubstrings }) => {
    const repo = makeTempDir();
    fs.mkdirSync(path.join(repo, '.crucible-runtime', 'worktrees', 'wt-task'), { recursive: true });
    const files: Record<string, string> = { 'specs/wt-task.md': '# Task\n' };
    if (statusJson) files['.crucible-runtime/status/wt-task.json'] = statusJson;
    if (trialJson) files['docs/trials/wt-task.json'] = trialJson;
    writeFiles(repo, files);

    const res = runConsultationPreflight(repo, {
      isFreshBackend: false,
      userMessage: 'Check specs/wt-task.md',
      execGit: () => '',
    });

    expect(res.degraded).toBe(false);
    expect(res.findings.filter((f) => f.kind === 'active-worktree').map((f) => f.summary)).toEqual([expectedWorktree]);
    const failing = res.findings.filter((f) => f.kind === 'failing-trial');
    if (expectFailing) {
      expect(failing).toHaveLength(1);
      for (const sub of expectedFailSubstrings ?? []) {
        expect(failing[0]!.summary).toContain(sub);
      }
    } else {
      expect(failing).toHaveLength(0);
    }
    expect(res.findings.some((f) => f.kind === 'spec-status' && f.summary.includes('specs/wt-task.md'))).toBe(true);
  });

  it('extracts referenced paths, detects missing-ref, blocks traversal, and reports spec-status', () => {
    const repo = makeTempDir();
    fs.mkdirSync(path.join(repo, '.crucible-runtime', 'worktrees', 'feat-alpha'), { recursive: true });
    writeFiles(repo, {
      'src/existing.ts': 'export const x = 1;\n',
      'specs/feat-alpha.md': '# Alpha\n',
      'specs/clean-spec.md': '# Clean\n',
      'docs/trials/feat-alpha.json': JSON.stringify({ slug: 'feat-alpha', status: 'FAILED', verify: { passed: false, failedStep: 'test' } }),
      'docs/trials/clean-spec.json': JSON.stringify({ slug: 'clean-spec', mergedCommitSha: '1234567', deterministicPassed: true, pendingEvaluators: [] }),
    });

    const userMessage = [
      'Please inspect `src/existing.ts#L10-L20`, src/missing-one.ts, `tests/missing-two.test.ts`,',
      'ignore ../secret and `specs/../../etc/passwd` and https://example.com/src/not-a-repo-path.ts,',
      'and check specs/feat-alpha.md as well as `specs/clean-spec.md`.',
      'Also missing: docs/a.md docs/b.md docs/c.md docs/d.md docs/e.md docs/f.md docs/g.md docs/h.md docs/i.md.',
    ].join(' ');

    const res = runConsultationPreflight(repo, {
      isFreshBackend: false,
      userMessage,
      execGit: () => '',
    });

    const missing = res.findings.filter((f) => f.kind === 'missing-ref').map((f) => f.summary);
    expect(missing).toContain('Referenced path not found: src/missing-one.ts');
    expect(missing).toContain('Referenced path not found: tests/missing-two.test.ts');
    expect(missing.some((s) => s.includes('secret') || s.includes('passwd') || s.includes('example.com'))).toBe(false);
    // 10-candidate cap: 3 existing + 7 missing = 10 total checked (docs/h.md and docs/i.md capped out)
    expect(missing).toHaveLength(7);

    const specStatus = res.findings.filter((f) => f.kind === 'spec-status');
    expect(specStatus).toHaveLength(1);
    expect(specStatus[0]!.summary).toContain('specs/feat-alpha.md');
    expect(specStatus[0]!.summary).toContain('active worktree');
    expect(specStatus[0]!.summary).toContain('failedStep: test');
  });

  it('detects slow/failing verify steps from cost-report.md only on fresh turns and caps at 3', () => {
    const repo = makeTempDir();
    writeFiles(repo, {
      '.crucible-runtime/cost-report.md': [
        '# Crucible Cost Report',
        '',
        '## 8. Verify ステップ別 所要時間',
        '',
        '| Step | 実行数 | 失敗数 | 合計時間 | 平均 | 最大 | 構成比 |',
        '| :--- | :---: | :---: | :---: | :---: | :---: | :---: |',
        '| `fast` | 5 | 0 | 10s | 2s | 3s | 5.0% |',
        '| `vitest` | 4 | 0 | 2m 44s | 41s | 50s | 60.0% |',
        '| `typecheck` | 4 | 2 | 40s | 10s | 15s | 15.0% |',
        '| `e2e` | 2 | 1 | 2m | 1m | 1m 10s | 15.0% |',
        '| `lint` | 3 | 0 | 90000ms | 30000ms | 35s | 5.0% |',
      ].join('\n'),
    });

    const freshRes = runConsultationPreflight(repo, {
      isFreshBackend: true,
      userMessage: 'hello',
      execGit: () => '',
    });
    const slow = freshRes.findings.filter((f) => f.kind === 'slow-verify');
    expect(slow).toHaveLength(3);
    expect(slow.map((s) => s.summary).join('\n')).toContain('typecheck');
    expect(slow.map((s) => s.summary).join('\n')).toContain('e2e');
    expect(slow.map((s) => s.summary).join('\n')).toContain('vitest');
    expect(slow.map((s) => s.summary).join('\n')).not.toContain('fast');

    const resumedRes = runConsultationPreflight(repo, {
      isFreshBackend: false,
      userMessage: 'hello',
      execGit: () => '',
    });
    expect(resumedRes.findings.filter((f) => f.kind === 'slow-verify')).toEqual([]);
  });

  it('enforces budgetMs deadline and truncates section cleanly to maxChars', () => {
    const repo = makeTempDir();
    writeFiles(repo, {
      '.crucible-runtime/cost-report.md': '| Step | Runs | Fails | Avg |\n| :--- | :---: | :---: | :---: |\n| `slow` | 1 | 1 | 45s |\n',
    });

    let tick = 0;
    const budgetRes = runConsultationPreflight(repo, {
      isFreshBackend: true,
      userMessage: 'check `src/missing.ts`',
      budgetMs: 100,
      now: () => {
        const cur = tick;
        tick += 60;
        return cur;
      },
      execGit: () => ' M src/a.ts\n',
    });
    expect(budgetRes.truncatedByBudget).toBe(true);
    expect(budgetRes.degraded).toBe(true);
    expect(budgetRes.findings.some((f) => f.kind === 'missing-ref')).toBe(true);
    expect(budgetRes.findings.some((f) => f.kind === 'dirty-workspace')).toBe(false);
    expect(budgetRes.findings.some((f) => f.kind === 'slow-verify')).toBe(false);
    expect(budgetRes.findings.some((f) => f.kind === 'preflight-degraded')).toBe(true);
    expect(budgetRes.section).toContain('[preflight-degraded]');
    expect(budgetRes.probeStates).toEqual([
      { probe: 'refs', state: 'ok' },
      { probe: 'worktrees', state: 'skipped', detail: 'budget exceeded' },
      { probe: 'dirty-workspace', state: 'skipped', detail: 'budget exceeded' },
      { probe: 'slow-verify', state: 'skipped', detail: 'budget exceeded' },
    ]);

    const maxRes = runConsultationPreflight(repo, {
      isFreshBackend: false,
      userMessage: 'check src/missing-very-long-one.ts src/missing-very-long-two.ts src/missing-very-long-three.ts',
      maxChars: 110,
      execGit: () => ' M src/changed-file.ts\n',
    });
    expect(maxRes.section.length).toBeLessThanOrEqual(110);
    expect(maxRes.section.endsWith('\n... (truncated)')).toBe(true);
  });
});

describe('preflight prompt & ChatViewProvider wiring', () => {
  it('injects preflightSection before ## User Message on fresh turns and prepends on resumed turns', () => {
    const repo = makeTempDir();
    const sess = createSession(repo, 'Preflight Prompt');
    const preflight = '## Deterministic Preflight Findings\n- [dirty-workspace] Uncommitted workspace changes: 1 file(s) (src/a.ts)';

    const fresh = buildConsultationPrompt(repo, sess, 'Analyze this', true, preflight);
    expect(fresh.indexOf(preflight)).toBeGreaterThan(-1);
    expect(fresh.indexOf(preflight)).toBeLessThan(fresh.indexOf('## User Message'));

    const resumedUnlocked = buildConsultationPrompt(repo, sess, 'Follow up', false, preflight);
    expect(resumedUnlocked.startsWith(`${preflight}\n\nFollow up`)).toBe(true);
    expect(resumedUnlocked).toContain('<!-- crucible-title:');

    const locked = renameSession(repo, sess.id, 'Locked');
    const resumedLocked = buildConsultationPrompt(repo, locked, 'Follow up', false, preflight);
    expect(resumedLocked).toBe(`${preflight}\n\nFollow up`);
  });

  it('wires runPreflight into ChatViewProvider turns and fails open if runPreflight throws', async () => {
    const repo = makeTempDir();
    const seenPrompts: string[] = [];
    const preflightCalls: Array<{ isFreshBackend: boolean; userMessage: string }> = [];

    const provider = new ChatViewProvider(makeMinimalVscode(repo), {
      notifyFn: () => {},
      importCostFn: () => {},
      runPreflight: (_root, opts) => {
        preflightCalls.push(opts);
        return { section: '## Deterministic Preflight Findings\n- [missing-ref] Referenced path not found: src/nope.ts' };
      },
      startAgyTurnFn: (p) => {
        seenPrompts.push(p.prompt);
        p.onDone?.({ kind: 'result', conversationId: 'conv-pf-1', response: 'Done', isError: false });
        return { cancel() {} };
      },
    });

    const sess = createSession(repo, 'View Preflight');
    await provider.handleMessage({ type: 'switchSession', sessionId: sess.id });
    await provider.handleMessage({ type: 'send', sessionId: sess.id, text: 'Check src/nope.ts' });

    expect(preflightCalls).toEqual([{ isFreshBackend: true, userMessage: 'Check src/nope.ts' }]);
    expect(seenPrompts[0]).toContain('[missing-ref] Referenced path not found: src/nope.ts');

    const degradedPosted: Array<Record<string, unknown>> = [];
    const degradedProvider = new ChatViewProvider(makeMinimalVscode(repo), {
      notifyFn: () => {},
      importCostFn: () => {},
      runPreflight: () => ({
        section: '',
        degraded: true,
        probeStates: [{ probe: 'dirty-workspace', state: 'unknown', detail: 'git timeout/error' }],
      }),
      startAgyTurnFn: (p) => {
        seenPrompts.push(p.prompt);
        p.onDone?.({ kind: 'result', conversationId: 'conv-pf-deg', response: 'OK-deg', isError: false });
        return { cancel() {} };
      },
    });
    degradedProvider.resolveWebviewView(
      {
        webview: {
          options: {},
          html: '',
          postMessage: async (m) => { degradedPosted.push(m as Record<string, unknown>); return true; },
          onDidReceiveMessage: () => ({ dispose() {} }),
        },
        onDidDispose: () => ({ dispose() {} }),
      },
      {},
      { isCancellationRequested: false },
    );

    const sessDeg = createSession(repo, 'Degraded');
    await degradedProvider.handleMessage({ type: 'switchSession', sessionId: sessDeg.id });
    await degradedProvider.handleMessage({ type: 'send', sessionId: sessDeg.id, text: 'Check degraded' });
    expect(seenPrompts[1]).toContain('[preflight-degraded]');
    expect(seenPrompts[1]).toContain('dirty-workspace=unknown (git timeout/error)');
    expect(degradedPosted.some((m) => m['type'] === 'status' && String(m['label']).includes('[preflight-degraded]'))).toBe(true);

    const throwPosted: Array<Record<string, unknown>> = [];
    const throwingProvider = new ChatViewProvider(makeMinimalVscode(repo), {
      notifyFn: () => {},
      importCostFn: () => {},
      runPreflight: () => { throw new Error('probe exploded'); },
      startAgyTurnFn: (p) => {
        seenPrompts.push(p.prompt);
        p.onDone?.({ kind: 'result', conversationId: 'conv-pf-2', response: 'OK', isError: false });
        return { cancel() {} };
      },
    });
    throwingProvider.resolveWebviewView(
      {
        webview: {
          options: {},
          html: '',
          postMessage: async (m) => { throwPosted.push(m as Record<string, unknown>); return true; },
          onDidReceiveMessage: () => ({ dispose() {} }),
        },
        onDidDispose: () => ({ dispose() {} }),
      },
      {},
      { isCancellationRequested: false },
    );

    const sess2 = createSession(repo, 'Fail Open');
    await throwingProvider.handleMessage({ type: 'switchSession', sessionId: sess2.id });
    await throwingProvider.handleMessage({ type: 'send', sessionId: sess2.id, text: 'Still works' });

    expect(seenPrompts[2]).toContain('## User Message\nStill works');
    expect(seenPrompts[2]).toContain('[preflight-degraded]');
    expect(seenPrompts[2]).toContain('probe exploded');
    expect(throwPosted.some((m) => m['type'] === 'status' && String(m['label']).includes('[preflight-degraded]'))).toBe(true);
  });

  it.each(['CRUCIBLE.md', 'ESSENTIAL.md'])('validates %s references in ROOT_CONFIG_FILES', (fileName) => {
    const missingRepo = makeTempDir();
    const missingRes = runConsultationPreflight(missingRepo, {
      isFreshBackend: true,
      userMessage: `Check \`${fileName}\` please`,
      execGit: () => '',
    });
    expect(missingRes.findings.some((f) => f.kind === 'missing-ref' && f.summary.includes(fileName))).toBe(true);

    const presentRepo = makeTempDir();
    writeFiles(presentRepo, { [fileName]: '# Doc\n' });
    const presentRes = runConsultationPreflight(presentRepo, {
      isFreshBackend: true,
      userMessage: `Check \`${fileName}\` please`,
      execGit: () => '',
    });
    expect(presentRes.findings.filter((f) => f.kind === 'missing-ref')).toEqual([]);
  });

  it('detects postMergeRegression, REVIEW_ACTION_NEEDED, and canMerge=false trials in preflight', () => {
    const repo = makeTempDir();
    writeFiles(repo, {
      'specs/reg-task.md': '# Reg Task\n',
      'specs/act-task.md': '# Action Needed Task\n',
      'docs/trials/reg-task.json': JSON.stringify({
        slug: 'reg-task',
        mergedCommitSha: 'abcdef1234567',
        deterministicPassed: true,
        postMergeRegression: true,
        canMerge: false,
      }),
      'docs/trials/act-task.json': JSON.stringify({
        slug: 'act-task',
        status: 'REVIEW_ACTION_NEEDED',
        deterministicPassed: true,
        canMerge: false,
      }),
    });
    const res = runConsultationPreflight(repo, {
      isFreshBackend: true,
      userMessage: 'Check reg-task and act-task status',
      execGit: () => '',
    });
    expect(res.section).toContain('reg-task');
    expect(res.section).toContain('act-task');
    expect(res.findings.some((f) => f.summary.includes('reg-task') && f.summary.includes('REGRESSION'))).toBe(true);
  });
});
