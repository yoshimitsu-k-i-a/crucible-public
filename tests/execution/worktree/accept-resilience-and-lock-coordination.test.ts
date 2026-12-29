import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { runCli } from '../../../src/cli.js';
import { DEFAULT_CONFIG } from '../../../src/config.js';
import type { CrucibleConfig } from '../../../src/types.js';
import { runWorkspaceBuild } from '../../../src/verification/evidence/verifier.js';
import {
  acceptWorktree,
  computeAcceptRepoLockTimeoutMs,
  runGit,
  startWorktree,
  verifyWorktreeTask,
  withRepoLock,
  withVerifyLock,
} from '../../../src/execution/worktree/worktree.js';

const tempDirs: string[] = [];
let templateRepo = '';

function makeIsolatedEnv(brainDir: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, CRUCIBLE_AGY_BRAIN_DIR: brainDir };
  delete env['CRUCIBLE_TIMEOUT_MS'];
  delete env['CRUCIBLE_VERIFY_LOCK'];
  return env;
}

function detachLinksRecursive(dir: string): void {
  if (!fs.existsSync(dir)) return;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isSymbolicLink()) try { fs.unlinkSync(full); } catch { try { fs.rmdirSync(full); } catch { /* ignore */ } }
    else if (e.isDirectory()) detachLinksRecursive(full);
  }
}

beforeAll(async () => {
  templateRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'crucible-accept-tpl-'));
  await runGit(templateRepo, ['init', '-b', 'main']);
  await runGit(templateRepo, ['config', 'user.name', 'Crucible Accept Test']);
  await runGit(templateRepo, ['config', 'user.email', 'accept-test@crucible.local']);
  fs.writeFileSync(path.join(templateRepo, 'package.json'), JSON.stringify({ name: 'accept-demo', version: '0.1.0', type: 'module', scripts: { test: 'node -e "process.exit(0)"' } }));
  fs.writeFileSync(path.join(templateRepo, 'crucible.config.json'), JSON.stringify({ ...structuredClone(DEFAULT_CONFIG), maxProductionLines: 3000, verifyCommands: [{ name: 'test', command: 'node -e "process.exit(0)"' }] }, null, 2));
  fs.writeFileSync(path.join(templateRepo, '.gitignore'), 'node_modules/\n.crucible-runtime/\n');
  fs.mkdirSync(path.join(templateRepo, 'src'), { recursive: true });
  fs.mkdirSync(path.join(templateRepo, 'specs'), { recursive: true });
  fs.writeFileSync(path.join(templateRepo, 'src', 'seed.ts'), 'export const SEED = 1;\n');
  await runGit(templateRepo, ['add', '.']);
  await runGit(templateRepo, ['commit', '-m', 'init']);
});

afterAll(() => {
  if (templateRepo) fs.rmSync(templateRepo, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    detachLinksRecursive(dir);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

async function createTempRepo(configOverrides: Partial<CrucibleConfig> = {}): Promise<{ repo: string; config: CrucibleConfig; brainDir: string }> {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'crucible-accept-res-'));
  const brainDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crucible-accept-brain-'));
  tempDirs.push(repo, brainDir);
  fs.cpSync(templateRepo, repo, { recursive: true });
  const config: CrucibleConfig = {
    ...structuredClone(DEFAULT_CONFIG),
    maxProductionLines: 3000,
    verifyCommands: [{ name: 'test', command: 'node -e "process.exit(0)"' }],
    ...configOverrides,
  };
  fs.writeFileSync(path.join(repo, 'crucible.config.json'), JSON.stringify(config, null, 2));
  await runGit(repo, ['add', 'crucible.config.json']);
  const status = await runGit(repo, ['status', '--short']);
  if (status) await runGit(repo, ['commit', '-m', 'configure test repo']);
  return { repo, config, brainDir };
}

async function prepareWorktreeCommit(repo: string, slug: string, fileRel: string, content: string): Promise<string> {
  fs.writeFileSync(path.join(repo, 'specs', `${slug}.md`), `# ${slug}\nTarget: \`${fileRel}\`\n`);
  const wt = await startWorktree({ repoRoot: repo, slug });
  const targetAbs = path.join(wt.worktreePath, fileRel);
  fs.mkdirSync(path.dirname(targetAbs), { recursive: true });
  fs.writeFileSync(targetAbs, content);
  await runGit(wt.worktreePath, ['add', '.']);
  await runGit(wt.worktreePath, ['commit', '-m', `feat(${slug}): update ${fileRel}`]);
  return wt.worktreePath;
}

async function waitForPathExists(targetPath: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!fs.existsSync(targetPath)) {
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${targetPath}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe('accept resilience and lock coordination', () => {
  it.each([
    { evaluatorTimeoutMs: 100_000, expectedWatchdogMs: 900_000 },
    { evaluatorTimeoutMs: 400_000, expectedWatchdogMs: 1_500_000 },
  ])('arms CLI watchdog for accept based on evaluatorTimeoutMs ($evaluatorTimeoutMs -> $expectedWatchdogMs)', async ({ evaluatorTimeoutMs, expectedWatchdogMs }) => {
    const { repo, brainDir } = await createTempRepo({ evaluatorTimeoutMs });
    await prepareWorktreeCommit(repo, 'cli-wd', 'src/cli-wd.ts', 'export const W = 1;\n');
    const armed: number[] = [];
    const code = await runCli(['merge', 'cli-wd', '--repo', repo], {
      armWatchdog: (ms) => { armed.push(ms); },
      env: makeIsolatedEnv(brainDir),
    });
    expect(code).toBe(0);
    expect(armed).toEqual([expectedWatchdogMs]);
    expect(armed[0]!).toBeGreaterThan(300_000);
    expect(armed[0]!).toBeGreaterThanOrEqual(evaluatorTimeoutMs * 3 + 300_000);
    expect(fs.existsSync(path.join(repo, 'src', 'cli-wd.ts'))).toBe(true);
  });

  it('supports withStepLock in runWorkspaceBuild across lockGroup, none, whenChanged-skip, fallback, and omitted modes', async () => {
    const { repo, config } = await createTempRepo();
    const noop = 'node -e "process.exit(0)"';

    const namedCalls: string[] = [];
    const namedRes = await runWorkspaceBuild(
      repo,
      { ...config, verifyCommands: [{ name: 'build', command: noop, lockGroup: 'dotnet' }] },
      { withStepLock: async (g, fn) => { namedCalls.push(g); return fn(); } },
    );
    expect(namedRes).toEqual({ ran: true, passed: true, detail: 'build passed' });
    expect(namedCalls).toEqual(['dotnet']);

    const defaultCalls: string[] = [];
    const defaultRes = await runWorkspaceBuild(
      repo,
      { ...config, verifyCommands: [{ name: 'build', command: noop }] },
      { withStepLock: async (g, fn) => { defaultCalls.push(g); return fn(); } },
    );
    expect(defaultRes).toEqual({ ran: true, passed: true, detail: 'build passed' });
    expect(defaultCalls).toEqual(['default']);

    const noneCalls: string[] = [];
    const noneRes = await runWorkspaceBuild(
      repo,
      { ...config, verifyCommands: [{ name: 'build', command: noop, lockGroup: 'none' }] },
      { withStepLock: async (g, fn) => { noneCalls.push(g); return fn(); } },
    );
    expect(noneRes).toEqual({ ran: true, passed: true, detail: 'build passed' });
    expect(noneCalls).toEqual([]);

    const skipCalls: string[] = [];
    const skipRes = await runWorkspaceBuild(
      repo,
      { ...config, verifyCommands: [{ name: 'build', command: noop, whenChanged: ['**/*.cs'], lockGroup: 'dotnet' }] },
      { changedFiles: ['src/seed.ts'], withStepLock: async (g, fn) => { skipCalls.push(g); return fn(); } },
    );
    expect(skipRes).toEqual({ ran: false, passed: true, detail: 'skipped (no matching changed files)' });
    expect(skipCalls).toEqual([]);

    // Omitted withStepLock preserves original return shape
    const omittedRes = await runWorkspaceBuild(repo, { ...config, verifyCommands: [{ name: 'build', command: noop, lockGroup: 'dotnet' }] });
    expect(omittedRes).toEqual({ ran: true, passed: true, detail: 'build passed' });

    // package.json scripts.build fallback uses 'default' lock group
    const pkgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crucible-pkg-build-'));
    tempDirs.push(pkgDir);
    fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ name: 'pkg-fb', version: '0.1.0', scripts: { build: 'node -e "process.exit(0)"' } }));
    const fbCalls: string[] = [];
    const fbRes = await runWorkspaceBuild(
      pkgDir,
      { evaluatorTimeoutMs: config.evaluatorTimeoutMs },
      { withStepLock: async (g, fn) => { fbCalls.push(g); return fn(); } },
    );
    expect(fbRes).toEqual({ ran: true, passed: true, detail: 'build passed' });
    expect(fbCalls).toEqual(['default']);
  });

  it.each([
    { mode: 'fallback' as const, lockGroup: 'dotnet', lockFileName: 'verify-dotnet.lock' },
    { mode: 'post-rebase' as const, lockGroup: undefined, lockFileName: 'verify.lock' },
    { mode: 'post-merge-build' as const, lockGroup: 'buildgrp', lockFileName: 'verify-buildgrp.lock' },
  ])('coordinates $mode verification/build with verify lock ($lockFileName)', async ({ mode, lockGroup, lockFileName }) => {
    const { repo, brainDir } = await createTempRepo();
    const runtimeDir = path.join(repo, '.crucible-runtime');
    const traceFile = path.join(runtimeDir, `trace-${mode}.log`);
    const sentinelFile = path.join(runtimeDir, `active-${mode}.flag`);
    const verifyLockPath = path.join(runtimeDir, lockFileName);
    const sq = (p: string) => `'${p.replace(/\\/g, '/')}'`;
    const traceCmd = `node -e "const fs=require('fs');fs.appendFileSync(${sq(traceFile)},'step:'+fs.existsSync(${sq(verifyLockPath)})+':overlap='+fs.existsSync(${sq(sentinelFile)})+'\\n')"`;

    const cmdName = mode === 'post-merge-build' ? 'build' : 'test';
    const config: CrucibleConfig = {
      ...structuredClone(DEFAULT_CONFIG),
      maxProductionLines: 3000,
      verifyCommands: [{ name: cmdName, command: traceCmd, tier: 'full', ...(lockGroup ? { lockGroup } : {}) }],
    };
    fs.writeFileSync(path.join(repo, 'crucible.config.json'), JSON.stringify(config, null, 2));
    await runGit(repo, ['add', 'crucible.config.json']);
    await runGit(repo, ['commit', '-m', `configure ${mode}`]);

    const slug = `coord-${mode}`;
    await prepareWorktreeCommit(repo, slug, `src/${slug}.ts`, `export const ${mode.replace(/-/g, '_')} = 1;\n`);

    if (mode === 'post-merge-build') {
      const v = await verifyWorktreeTask({ repoRoot: repo, slug, config, tier: 'full' });
      expect(v.passed).toBe(true);
      fs.writeFileSync(traceFile, '', 'utf8'); // clear verifyWorktreeTask entry; assert only acceptWorktree's root build
    } else if (mode === 'post-rebase') {
      fs.writeFileSync(path.join(repo, 'src', 'base-advance.ts'), 'export const BASE = 2;\n');
      await runGit(repo, ['add', 'src/base-advance.ts']);
      await runGit(repo, ['commit', '-m', 'advance base']);
    }

    let releaseHolder!: () => void;
    const holderDone = new Promise<void>((r) => { releaseHolder = r; });
    let holderEntered!: () => void;
    const enteredPromise = new Promise<void>((r) => { holderEntered = r; });

    const holder = withVerifyLock(repo, async () => {
      fs.writeFileSync(sentinelFile, 'held', 'utf8');
      fs.appendFileSync(traceFile, 'holder:enter\n');
      holderEntered();
      await holderDone;
      fs.appendFileSync(traceFile, 'holder:exit\n');
      fs.rmSync(sentinelFile, { force: true });
    }, { ...(lockGroup ? { lockGroup } : {}), timeoutMs: 10_000 });

    await enteredPromise;
    const acceptPromise = acceptWorktree({ repoRoot: repo, slug, brainDir, env: makeIsolatedEnv(brainDir) });
    await waitForPathExists(path.join(runtimeDir, 'repo.lock'));
    await new Promise((r) => setTimeout(r, 140));
    releaseHolder();

    const [acceptRes] = await Promise.all([acceptPromise, holder]);
    expect(acceptRes.mergedCommitSha).toMatch(/^[0-9a-f]{40}$/);
    const lines = fs.readFileSync(traceFile, 'utf8').trim().split(/\r?\n/);
    expect(lines).toEqual(['holder:enter', 'holder:exit', 'step:true:overlap=false']);
    expect(fs.existsSync(verifyLockPath)).toBe(false);
    expect(fs.existsSync(path.join(runtimeDir, 'repo.lock'))).toBe(false);
  });

  it('computes extended repo.lock wait timeout, waits for active repo.lock holder, and honors explicit repoLockTimeoutMs', async () => {
    expect(computeAcceptRepoLockTimeoutMs(100_000)).toBe(600_000);
    expect(computeAcceptRepoLockTimeoutMs(500_000)).toBe(1_000_000);
    expect(computeAcceptRepoLockTimeoutMs(900_000)).toBe(1_800_000);

    const { repo, brainDir } = await createTempRepo({ evaluatorTimeoutMs: 100_000 });
    await prepareWorktreeCommit(repo, 'wait-ok', 'src/wait-ok.ts', 'export const OK = 1;\n');
    await prepareWorktreeCommit(repo, 'wait-timeout', 'src/wait-timeout.ts', 'export const TO = 1;\n');

    // 1. Default extended timeout waits for concurrent repo.lock holder and succeeds
    const events: string[] = [];
    let releaseFirst!: () => void;
    const firstHold = new Promise<void>((r) => { releaseFirst = r; });
    let firstEntered!: () => void;
    const firstEnteredPromise = new Promise<void>((r) => { firstEntered = r; });

    const lockHolder = withRepoLock(repo, async () => {
      events.push('repo-lock:enter');
      firstEntered();
      await firstHold;
      events.push('repo-lock:exit');
    }, 5_000);

    await firstEnteredPromise;
    const acceptWaitPromise = acceptWorktree({
      repoRoot: repo,
      slug: 'wait-ok',
      brainDir,
      env: makeIsolatedEnv(brainDir),
    }).then((r) => {
      events.push('accept:done');
      return r;
    });
    await new Promise((r) => setTimeout(r, 150));
    releaseFirst();

    const [accepted] = await Promise.all([acceptWaitPromise, lockHolder]);
    expect(accepted.mergedCommitSha).toMatch(/^[0-9a-f]{40}$/);
    expect(events).toEqual(['repo-lock:enter', 'repo-lock:exit', 'accept:done']);

    // 2. Explicit repoLockTimeoutMs rejects deterministically when repo.lock stays held past timeout
    let releaseSecond!: () => void;
    const secondHold = new Promise<void>((r) => { releaseSecond = r; });
    let secondEntered!: () => void;
    const secondEnteredPromise = new Promise<void>((r) => { secondEntered = r; });

    const longHolder = withRepoLock(repo, async () => {
      secondEntered();
      await secondHold;
    }, 5_000);

    await secondEnteredPromise;
    await expect(
      acceptWorktree({
        repoRoot: repo,
        slug: 'wait-timeout',
        repoLockTimeoutMs: 120,
        brainDir,
        env: makeIsolatedEnv(brainDir),
      }),
    ).rejects.toThrow(/Timed out waiting for Crucible repository lock.*after 120ms/);
    releaseSecond();
    await longHolder;
  });
});
