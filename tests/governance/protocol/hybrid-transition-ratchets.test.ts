import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG } from '../../../src/config.js';
import { lintSpecMarkdown } from '../../../src/governance/protocol/spec-lint.js';
import { evaluateSpecWriteGuard, formatWriteGuardPromptConstraint, parseSpecHeaderKindAndTransition, VALID_TASK_KINDS } from '../../../src/governance/write-guard/write-guard.js';
import { claimNextOrchestratorDispatches, submitOrchestratorRequest } from '../../../src/orchestration/queue/orchestrator.js';
import {
  buildOrchestratorVerifyContext,
  cancelArchitecturalTransition,
  declareArchitecturalTransition,
  getArchitecturalTransition,
  listArchitecturalTransitions,
  reconcileArchitecturalTransitions,
  recordTransitionWaiverApplication,
  resolveActiveTransitionForTask,
  runOrchestratorTick,
} from '../../../src/orchestration/dispatch/orchestrator-runner.js';
import type { ArchitecturalTransitionWaiver, CrucibleConfig, TaskKind } from '../../../src/types.js';
import { computeTaskNetProductionLines, computeTaskProductionLineDeltas, DEFAULT_STRUCTURAL_RATCHET_CONFIG, evaluateStructuralRatchets, resolveStructuralRatchetConfig, verifyWorkspace } from '../../../src/verification/evidence/verifier.js';
import { runGit } from '../../../src/execution/worktree/git-client.js';
import { cleanupTempDirs, createCachedGitRepoFactory } from '../../helpers/git-repo-fixture.js';

const tempDirs: string[] = [];
const repoFactory = createCachedGitRepoFactory({
  prefix: 'crucible-hybrid-',
  userName: 'Crucible Hybrid',
  userEmail: 'hybrid@crucible.local',
  populate: (repo) => {
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'tests'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.gitignore'), '.crucible-runtime/\n');
    fs.writeFileSync(path.join(repo, 'src', 'a.ts'), "import { b } from './b.js';\nexport const a = b + 1;\n");
    fs.writeFileSync(path.join(repo, 'src', 'b.ts'), 'export const b = 1;\n');
    fs.writeFileSync(
      path.join(repo, 'src', 'legacy.ts'),
      Array.from({ length: 12 }, (_, i) => `export const l${i} = ${i};`).join('\n') + '\n',
    );
    fs.writeFileSync(path.join(repo, 'tests', 'existing.test.ts'), 'export const old = 1;\n');
  },
});

const mkDir = (): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crucible-hybrid-unit-'));
  tempDirs.push(dir);
  return dir;
};

const makeWaiver = (overrides: Partial<ArchitecturalTransitionWaiver> = {}): ArchitecturalTransitionWaiver => ({
  id: 'mig-wave',
  reason: 'temporary adapter expansion before legacy removal',
  scopeGlobs: ['src/mig/**'],
  allowedHubs: ['src/legacy.ts'],
  maxTemporaryNetLines: 120,
  maxSteps: 3,
  appliedSlugs: [],
  status: 'active',
  createdAt: '2026-12-20T00:00:00.000Z',
  expiresAt: '2026-12-30T00:00:00.000Z',
  ...overrides,
});

afterEach(() => cleanupTempDirs(tempDirs));
afterAll(() => repoFactory.dispose());

describe('consolidate TaskKind & signed net production LOC', () => {
  it('accepts consolidate in VALID_TASK_KINDS, parseSpecHeaderKindAndTransition, and lintSpecMarkdown', () => {
    const kinds: readonly TaskKind[] = VALID_TASK_KINDS;
    expect(kinds).toEqual(['explore', 'build', 'refine', 'consolidate']);

    expect(parseSpecHeaderKindAndTransition('# S\n- **Kind:** CONSOLIDATE\n- **Transition:** mig-wave\n')).toEqual({
      taskKind: 'consolidate',
      transitionId: 'mig-wave',
    });
    expect(parseSpecHeaderKindAndTransition('# S\n- **Transition-Waiver:** Bad_Id\n')).toEqual({
      invalidTransitionRaw: 'Bad_Id',
    });

    const repo = mkDir();
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'a.ts'), 'export const a = 1;\n', 'utf8');
    const lint = lintSpecMarkdown({
      repoRoot: repo,
      specPath: 'specs/cleanup.md',
      markdown: '# Cleanup\n- **Kind:** consolidate\n- **Complexity:** simple\n## Goal\nClean `a`.\n## Target Scope\n- `src/a.ts`\n## Acceptance Criteria\n- Done.\n',
    });
    expect(lint.errors).toEqual([]);
    expect(lint.parsedTaskKind).toBe('consolidate');
  });

  it('reports signed negative net production LOC and enforces maxTaskNetLines only on positive excess', async () => {
    const repo = await repoFactory.cloneRepo({ linkNodeModules: false });
    tempDirs.push(repo);
    const cfg: CrucibleConfig = {
      ...structuredClone(DEFAULT_CONFIG),
      maxProductionLines: 0,
      maxTaskNetLines: 5,
      verifyCommands: [{ name: 'ok', command: 'node -e "process.exit(0)"' }],
    };

    fs.writeFileSync(path.join(repo, 'src', 'legacy.ts'), 'export const l0 = 0;\n');
    expect(await computeTaskNetProductionLines(repo, 'main')).toBe(-11);
    const pass = await verifyWorkspace(repo, cfg, { baseRef: 'main', disableWriteGuard: true });
    expect(pass.passed).toBe(true);
    expect(pass.steps.find((s) => s.step === 'task-loc-cap')?.detail).toBe('Task net production LOC -11/5 (base main).');

    fs.writeFileSync(
      path.join(repo, 'src', 'extra.ts'),
      Array.from({ length: 20 }, (_, i) => `export const e${i} = ${i};`).join('\n') + '\n',
    );
    expect(await computeTaskNetProductionLines(repo, 'main')).toBe(9);
    const fail = await verifyWorkspace(repo, cfg, { baseRef: 'main', disableWriteGuard: true });
    expect(fail.passed).toBe(false);
    expect(fail.steps.find((s) => s.step === 'task-loc-cap')?.detail).toContain('9 > 5');
  });
});

describe('WriteGuard consolidate relaxation & anti-abuse invariants', () => {
  const consolidateSpec = '# Specification: cleanup-task\n- **Kind:** consolidate\n\n## Target Scope\n- `src/legacy.ts`\n';
  const lockedSpec = `${consolidateSpec}\nKeep all existing test files intact.\n`;

  it.each<{
    name: string;
    spec?: string;
    changed: string[];
    existing?: string[];
    net?: number;
    waiver?: ArchitecturalTransitionWaiver | null;
    maxCallers?: number;
    passed: boolean;
    relaxed?: boolean;
    violation?: { kind: string; rule: string };
  }>([
    {
      name: 'subtractive consolidate unlocks existing test edits and bounded caller updates',
      changed: ['src/legacy.ts', 'src/caller-1.ts', 'tests/existing.test.ts'],
      existing: ['src/legacy.ts', 'src/caller-1.ts', 'tests/existing.test.ts'],
      net: -10,
      passed: true,
      relaxed: true,
    },
    {
      name: 'zero net consolidate unlocks bounded relaxation',
      changed: ['src/legacy.ts', 'tests/existing.test.ts'],
      existing: ['tests/existing.test.ts'],
      net: 0,
      passed: true,
      relaxed: true,
    },
    {
      name: 'subtractive consolidate still enforces caller limit cap',
      changed: ['src/legacy.ts', 'src/c1.ts', 'src/c2.ts', 'src/c3.ts'],
      net: -5,
      maxCallers: 2,
      passed: false,
      relaxed: true,
      violation: { kind: 'outside-allowed', rule: 'consolidate-caller-limit (3 > 2)' },
    },
    {
      name: 'subtractive consolidate still respects existing-test lock directive',
      spec: lockedSpec,
      changed: ['src/legacy.ts', 'tests/existing.test.ts'],
      existing: ['tests/existing.test.ts'],
      net: -5,
      passed: false,
      relaxed: true,
      violation: { kind: 'verification-surface', rule: 'existing-test-protected' },
    },
    {
      name: 'positive net consolidate without waiver fails anti-abuse check',
      changed: ['src/legacy.ts'],
      net: 12,
      passed: false,
      relaxed: false,
      violation: { kind: 'consolidate-invariant', rule: 'consolidate-net-loc-positive' },
    },
    {
      name: 'positive net consolidate with active scoped waiver passes within bounds',
      changed: ['src/legacy.ts', 'src/mig/adapter.ts', 'tests/existing.test.ts'],
      existing: ['tests/existing.test.ts'],
      net: 40,
      waiver: makeWaiver(),
      passed: true,
      relaxed: true,
    },
    {
      name: 'positive net consolidate rejects files outside waiver scopeGlobs',
      changed: ['src/legacy.ts', 'src/other/file.ts'],
      net: 20,
      waiver: makeWaiver(),
      passed: false,
      relaxed: true,
      violation: { kind: 'outside-allowed', rule: 'Target Scope (outside transition waiver scope)' },
    },
    {
      name: 'positive net consolidate rejects waiver exceeding maxTemporaryNetLines',
      changed: ['src/legacy.ts'],
      net: 200,
      waiver: makeWaiver({ maxTemporaryNetLines: 50 }),
      passed: false,
      relaxed: false,
      violation: { kind: 'consolidate-invariant', rule: 'transition-waiver-loc-exceeded' },
    },
    {
      name: 'positive net consolidate rejects expired waiver',
      changed: ['src/legacy.ts'],
      net: 20,
      waiver: makeWaiver({ expiresAt: '2026-12-01T00:00:00.000Z' }),
      passed: false,
      relaxed: false,
      violation: { kind: 'consolidate-invariant', rule: 'consolidate-net-loc-positive' },
    },
    {
      name: 'omitted netProductionLines without waiver fails closed without relaxation',
      changed: ['src/legacy.ts', 'src/caller.ts'],
      passed: false,
      relaxed: false,
      violation: { kind: 'outside-allowed', rule: 'Target Scope' },
    },
  ])('$name', ({ spec, changed, existing, net, waiver, maxCallers, passed, relaxed, violation }) => {
    const res = evaluateSpecWriteGuard({
      specMarkdown: spec ?? consolidateSpec,
      specPath: 'specs/cleanup-task.md',
      changedFiles: changed,
      ...(existing ? { existingFiles: existing } : {}),
      ...(net !== undefined ? { netProductionLines: net } : {}),
      ...(waiver !== undefined ? { transitionWaiver: waiver } : {}),
      ...(maxCallers !== undefined ? { consolidateMaxExtraCallerFiles: maxCallers } : {}),
      now: '2026-12-21T00:00:00.000Z',
    });
    expect(res.passed).toBe(passed);
    expect(Boolean(res.consolidateRelaxationApplied)).toBe(Boolean(relaxed));
    if (violation) {
      expect(res.blockingViolations).toEqual(
        expect.arrayContaining([expect.objectContaining({ kind: violation.kind, matchedRule: violation.rule })]),
      );
    }
  });

  it('includes consolidate guardrail note in prompt constraints only for consolidate specs', () => {
    expect(formatWriteGuardPromptConstraint({ specMarkdown: consolidateSpec })).toContain('Write Guard Consolidate Mode');
    expect(formatWriteGuardPromptConstraint({ specMarkdown: '# S\n- **Kind:** build\n## Target Scope\n- `src/a.ts`\n' })).not.toContain('Consolidate Mode');
  });
});

describe('structural ratchets & Architectural Transition waiver', () => {
  it('defaults structuralRatchet mode to advisory while honoring explicit blocking and off modes', () => {
    expect(DEFAULT_STRUCTURAL_RATCHET_CONFIG.mode).toBe('advisory');
    expect(resolveStructuralRatchetConfig().mode).toBe('advisory');
    expect(resolveStructuralRatchetConfig({ mode: 'blocking' }).mode).toBe('blocking');
    expect(resolveStructuralRatchetConfig({ mode: 'off' }).mode).toBe('off');
  });

  it('reports new import cycles as advisory by default, blocks when explicit, and ignores pre-existing cycles unless waived', async () => {
    const repo = await repoFactory.cloneRepo({ linkNodeModules: false });
    tempDirs.push(repo);
    // Establish a pre-existing cycle between src/c1.ts <-> src/c2.ts on main
    fs.writeFileSync(path.join(repo, 'src', 'c1.ts'), "import { c2 } from './c2.js';\nexport const c1 = c2;\n");
    fs.writeFileSync(path.join(repo, 'src', 'c2.ts'), "import { c1 } from './c1.js';\nexport const c2 = c1;\n");
    await runGit(repo, ['add', '.']);
    await runGit(repo, ['commit', '-m', 'add baseline cycle']);

    // Touching existing cycle without adding a new cycle passes
    fs.writeFileSync(path.join(repo, 'src', 'c1.ts'), "import { c2 } from './c2.js';\nexport const c1 = c2 + 1;\n");
    const unchangedCycle = await evaluateStructuralRatchets({
      targetDir: repo, baseRef: 'main', changedFiles: ['src/c1.ts'], taskKind: 'build',
    });
    expect(unchangedCycle.enabled).toBe(true);
    expect(unchangedCycle.passed).toBe(true);
    expect(unchangedCycle.newCycles).toEqual([]);

    // Introducing a new cycle src/a.ts <-> src/b.ts is advisory by default and fails only with explicit blocking mode
    fs.writeFileSync(path.join(repo, 'src', 'b.ts'), "import { a } from './a.js';\nexport const b = a + 1;\n");
    const advisory = await evaluateStructuralRatchets({
      targetDir: repo, baseRef: 'main', changedFiles: ['src/b.ts'], taskKind: 'build',
    });
    expect(advisory.mode).toBe('advisory');
    expect(advisory.passed).toBe(true);
    expect(advisory.summary).toContain('advisory');
    expect(advisory.newCycles).toEqual([['src/a.ts', 'src/b.ts', 'src/a.ts']]);

    const blocked = await evaluateStructuralRatchets({
      targetDir: repo, baseRef: 'main', changedFiles: ['src/b.ts'], taskKind: 'build', config: { mode: 'blocking' },
    });
    expect(blocked.passed).toBe(false);
    expect(blocked.newCycles).toEqual([['src/a.ts', 'src/b.ts', 'src/a.ts']]);

    // Transition waiver with allowTemporaryCycles waives scoped new cycle
    const waived = await evaluateStructuralRatchets({
      targetDir: repo, baseRef: 'main', changedFiles: ['src/b.ts'], taskKind: 'consolidate',
      config: { mode: 'blocking' },
      transitionWaiver: makeWaiver({ scopeGlobs: ['src/*.ts'], allowTemporaryCycles: true }),
      now: '2026-12-21T00:00:00.000Z',
    });
    expect(waived.passed).toBe(true);
    expect(waived.newCycles).toEqual([]);
    expect(waived.waiverId).toBe('mig-wave');

    // Explore skips ratchets cleanly
    const explore = await evaluateStructuralRatchets({
      targetDir: repo, baseRef: 'main', changedFiles: ['src/b.ts'], taskKind: 'explore',
    });
    expect(explore.enabled).toBe(false);
    expect(explore.passed).toBe(true);
  });

  it('blocks hub net growth on declared/high-fan-in/oversized hubs and respects transition waiver in verifyWorkspace', async () => {
    const repo = await repoFactory.cloneRepo({ linkNodeModules: false });
    tempDirs.push(repo);
    const bigBlock = Array.from({ length: 10 }, (_, i) => `export const g${i} = ${i};`).join('\n') + '\n';
    fs.writeFileSync(path.join(repo, 'src', 'legacy.ts'), `${bigBlock}${fs.readFileSync(path.join(repo, 'src', 'legacy.ts'), 'utf8')}`);
    const cfg: CrucibleConfig = {
      ...structuredClone(DEFAULT_CONFIG),
      maxProductionLines: 0,
      structureChecks: { mode: 'blocking', hubFiles: ['src/legacy.ts'], maxHubNetLines: 5, hubFanInThreshold: 2, hubLineThreshold: 20 },
      verifyCommands: [{ name: 'ok', command: 'node -e "process.exit(0)"' }],
    };

    const fail = await verifyWorkspace(repo, cfg, { baseRef: 'main', changedFiles: ['src/legacy.ts'], disableWriteGuard: true, taskKind: 'refine' });
    expect(fail.passed).toBe(false);
    expect(fail.structuralRatchet?.hubFindings).toEqual([
      expect.objectContaining({ filePath: 'src/legacy.ts', reason: 'declared', netAddedLines: 10 }),
    ]);
    expect(fail.steps.at(-1)?.step).toBe('structural-ratchet');

    const pass = await verifyWorkspace(repo, cfg, {
      baseRef: 'main', changedFiles: ['src/legacy.ts'], disableWriteGuard: true, taskKind: 'consolidate',
      transitionWaiver: makeWaiver(), now: '2026-12-21T00:00:00.000Z',
    });
    expect(pass.passed).toBe(true);
    expect(pass.structuralRatchet?.waivedHubFindings).toHaveLength(1);
    expect(pass.structuralRatchet?.durationMs).toBeLessThan(2000);

    const advisoryCfg: CrucibleConfig = {
      ...cfg,
      structureChecks: { hubFiles: ['src/legacy.ts'], maxHubNetLines: 5, hubFanInThreshold: 2, hubLineThreshold: 20 },
    };
    const advisoryRes = await verifyWorkspace(repo, advisoryCfg, { baseRef: 'main', changedFiles: ['src/legacy.ts'], disableWriteGuard: true, taskKind: 'refine' });
    expect(advisoryRes.passed).toBe(true);
    expect(advisoryRes.structuralRatchet?.mode).toBe('advisory');
    expect(advisoryRes.structuralRatchet?.passed).toBe(true);
    expect(advisoryRes.structuralRatchet?.hubFindings).toEqual([
      expect.objectContaining({ filePath: 'src/legacy.ts', reason: 'declared', netAddedLines: 10 }),
    ]);
  });

  it('computes perFileNet and netTotal automatically when omitted in direct evaluateStructuralRatchets calls', async () => {
    const repo = await repoFactory.cloneRepo({ linkNodeModules: false });
    tempDirs.push(repo);
    const bigBlock = Array.from({ length: 10 }, (_, i) => `export const f${i} = ${i};`).join('\n') + '\n';
    fs.writeFileSync(path.join(repo, 'src', 'legacy.ts'), `${bigBlock}${fs.readFileSync(path.join(repo, 'src', 'legacy.ts'), 'utf8')}`);

    const advisory = await evaluateStructuralRatchets({
      targetDir: repo, baseRef: 'main', changedFiles: ['src/legacy.ts'], taskKind: 'refine',
      config: { hubFiles: ['src/legacy.ts'], maxHubNetLines: 5 },
    });
    expect(advisory.mode).toBe('advisory');
    expect(advisory.passed).toBe(true);
    expect(advisory.hubFindings).toEqual([
      expect.objectContaining({ filePath: 'src/legacy.ts', reason: 'declared', netAddedLines: 10 }),
    ]);

    const blocking = await evaluateStructuralRatchets({
      targetDir: repo, baseRef: 'main', changedFiles: ['src/legacy.ts'], taskKind: 'refine',
      config: { mode: 'blocking', hubFiles: ['src/legacy.ts'], maxHubNetLines: 5 },
    });
    expect(blocking.passed).toBe(false);
    expect(blocking.hubFindings).toEqual([
      expect.objectContaining({ filePath: 'src/legacy.ts', reason: 'declared', netAddedLines: 10 }),
    ]);

    const waiverExceeded = await evaluateStructuralRatchets({
      targetDir: repo, baseRef: 'main', changedFiles: ['src/legacy.ts'], taskKind: 'consolidate',
      config: { mode: 'blocking', hubFiles: ['src/legacy.ts'], maxHubNetLines: 5 },
      transitionWaiver: makeWaiver({ maxTemporaryNetLines: 5 }),
      now: '2026-12-21T00:00:00.000Z',
    });
    expect(waiverExceeded.passed).toBe(false);
    expect(waiverExceeded.waiverId).toBeUndefined();
    expect(waiverExceeded.hubFindings).toHaveLength(1);
    expect(waiverExceeded.waivedHubFindings).toHaveLength(0);

    const waiverApplied = await evaluateStructuralRatchets({
      targetDir: repo, baseRef: 'main', changedFiles: ['src/legacy.ts'], taskKind: 'consolidate',
      config: { mode: 'blocking', hubFiles: ['src/legacy.ts'], maxHubNetLines: 5 },
      transitionWaiver: makeWaiver({ maxTemporaryNetLines: 15 }),
      now: '2026-12-21T00:00:00.000Z',
    });
    expect(waiverApplied.passed).toBe(true);
    expect(waiverApplied.waiverId).toBe('mig-wave');
    expect(waiverApplied.hubFindings).toHaveLength(0);
    expect(waiverApplied.waivedHubFindings).toHaveLength(1);

    const boundary = await evaluateStructuralRatchets({
      targetDir: repo, baseRef: 'main', changedFiles: ['src/legacy.ts'], taskKind: 'refine',
      config: { mode: 'blocking', hubFiles: ['src/legacy.ts'], maxHubNetLines: 10 },
    });
    expect(boundary.passed).toBe(true);
    expect(boundary.hubFindings).toHaveLength(0);

    const overrideUnder = await evaluateStructuralRatchets({
      targetDir: repo, baseRef: 'main', changedFiles: ['src/legacy.ts'], taskKind: 'refine',
      config: { mode: 'blocking', hubFiles: ['src/legacy.ts'], maxHubNetLines: 5 },
      perFileNet: new Map([['./src\\legacy.ts', 2]]),
    });
    expect(overrideUnder.passed).toBe(true);
    expect(overrideUnder.hubFindings).toHaveLength(0);

    const overrideOver = await evaluateStructuralRatchets({
      targetDir: repo, baseRef: 'main', changedFiles: ['src/legacy.ts'], taskKind: 'refine',
      config: { mode: 'blocking', hubFiles: ['src/legacy.ts'], maxHubNetLines: 5 },
      perFileNet: new Map([['/src\\legacy.ts', 20]]),
    });
    expect(overrideOver.passed).toBe(false);
    expect(overrideOver.hubFindings).toEqual([
      expect.objectContaining({ filePath: 'src/legacy.ts', reason: 'declared', netAddedLines: 20 }),
    ]);

    const duplicateCanonicalFirst = await evaluateStructuralRatchets({
      targetDir: repo, baseRef: 'main', changedFiles: ['src/legacy.ts'], taskKind: 'refine',
      config: { mode: 'blocking', hubFiles: ['src/legacy.ts'], maxHubNetLines: 5 },
      perFileNet: new Map([['src/legacy.ts', 5], ['./src/legacy.ts', 5]]),
    });
    expect(duplicateCanonicalFirst.passed).toBe(true);
    expect(duplicateCanonicalFirst.hubFindings).toHaveLength(0);

    const duplicateAliasFirst = await evaluateStructuralRatchets({
      targetDir: repo, baseRef: 'main', changedFiles: ['src/legacy.ts'], taskKind: 'refine',
      config: { mode: 'blocking', hubFiles: ['src/legacy.ts'], maxHubNetLines: 5 },
      perFileNet: new Map([['./src\\legacy.ts', 20], ['src/legacy.ts', 5]]),
    });
    expect(duplicateAliasFirst.passed).toBe(true);
    expect(duplicateAliasFirst.hubFindings).toHaveLength(0);

    fs.writeFileSync(
      path.join(repo, 'src', 'untracked-hub.ts'),
      Array.from({ length: 8 }, (_, i) => `export const u${i} = ${i};`).join('\n') + '\n',
    );
    const precomputed = await computeTaskProductionLineDeltas(repo, 'main');
    const untrackedFallback = await evaluateStructuralRatchets({
      targetDir: repo, baseRef: 'main', changedFiles: ['./src\\untracked-hub.ts'], taskKind: 'refine',
      config: { mode: 'blocking', hubFiles: ['/src/untracked-hub.ts'], maxHubNetLines: 5 },
    });
    const untrackedPrecomputed = await evaluateStructuralRatchets({
      targetDir: repo, baseRef: 'main', changedFiles: ['./src\\untracked-hub.ts'], taskKind: 'refine',
      config: { mode: 'blocking', hubFiles: ['/src/untracked-hub.ts'], maxHubNetLines: 5 },
      perFileNet: precomputed.perFileNet,
      netTotal: precomputed.netTotal,
    });
    expect(untrackedFallback.passed).toBe(false);
    expect(untrackedFallback.hubFindings).toEqual([
      expect.objectContaining({ filePath: 'src/untracked-hub.ts', reason: 'declared', netAddedLines: 8 }),
    ]);
    const { durationMs: _fallbackMs, ...fallbackRest } = untrackedFallback;
    const { durationMs: _precomputedMs, ...precomputedRest } = untrackedPrecomputed;
    expect(fallbackRest).toEqual(precomputedRest);
  });
});

describe('orchestrator Architectural Transition lifecycle & tick reconciliation', () => {
  it('declares, validates bounds, applies during impl, reconciles on retire/consolidate merge or expiry, and cancels', async () => {
    const repo = mkDir();
    expect(() => declareArchitecturalTransition(repo, { id: 'Bad_Id', reason: 'x', scopeGlobs: ['src/**'] })).toThrow();
    expect(() => declareArchitecturalTransition(repo, { id: 'bad-glob', reason: 'x', scopeGlobs: ['../secret'] })).toThrow();
    expect(() => declareArchitecturalTransition(repo, { id: 'bad-cap', reason: 'x', scopeGlobs: ['src/**'], maxSteps: 99 })).toThrow();
    expect(() => declareArchitecturalTransition(repo, {
      id: 'bad-exp', reason: 'x', scopeGlobs: ['src/**'], now: '2026-12-21T00:00:00.000Z', expiresAt: '2026-12-20T00:00:00.000Z',
    })).toThrow();

    const w = declareArchitecturalTransition(repo, {
      id: 'mig-wave',
      reason: 'temporary adapter bridge',
      scopeGlobs: ['src/mig/**'],
      allowedSlugs: ['step-add', 'step-retire'],
      retireSlug: 'step-retire',
      maxSteps: 2,
      now: '2026-12-20T00:00:00.000Z',
      expiresAt: '2026-12-25T00:00:00.000Z',
    });
    expect(w.status).toBe('active');
    expect(listArchitecturalTransitions(repo, { status: 'active' })).toHaveLength(1);
    expect(resolveActiveTransitionForTask(repo, { slug: 'other', transitionId: 'mig-wave', now: '2026-12-21T00:00:00.000Z' })).toBeNull();

    fs.mkdirSync(path.join(repo, 'specs'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'specs', 'step-add.md'), '# Add\n- **Kind:** consolidate\n- **Transition:** mig-wave\n');
    fs.writeFileSync(path.join(repo, 'specs', 'step-retire.md'), '# Retire\n- **Kind:** consolidate\n- **Transition:** mig-wave\n');
    submitOrchestratorRequest(repo, { slug: 'step-add', title: 'Add bridge', skipDesign: true, specPath: 'specs/step-add.md', scopeGlobs: ['src/mig/a.ts'], gatePolicy: { mergeApproval: 'auto' } });

    const verifyCtx = buildOrchestratorVerifyContext(repo, {
      slug: 'step-add', specMarkdown: fs.readFileSync(path.join(repo, 'specs', 'step-add.md'), 'utf8'), now: '2026-12-21T00:00:00.000Z',
    });
    expect(verifyCtx.taskKind).toBe('consolidate');
    expect(verifyCtx.transitionWaiver?.id).toBe('mig-wave');

    let seenWaiverId: string | undefined;
    await runOrchestratorTick(repo, {
      now: '2026-12-21T01:00:00.000Z',
      adapters: {
        runImpl: async (_d, ctx) => { seenWaiverId = ctx.activeTransition?.id; return { outcome: 'COMPLETED', note: 'ok' }; },
      },
    });
    expect(seenWaiverId).toBe('mig-wave');
    expect(getArchitecturalTransition(repo, 'mig-wave')?.appliedSlugs).toEqual(['step-add']);

    // Completing retireSlug merge reconciles the waiver automatically
    submitOrchestratorRequest(repo, { slug: 'step-retire', title: 'Retire legacy', skipDesign: true, specPath: 'specs/step-retire.md', scopeGlobs: ['src/mig/b.ts'], gatePolicy: { mergeApproval: 'auto' } });
    const cRetire = claimNextOrchestratorDispatches(repo, { now: '2026-12-21T02:00:00.000Z' });
    expect(cRetire.claimed.some((c) => c.item.slug === 'step-retire')).toBe(true);
    recordTransitionWaiverApplication(repo, 'mig-wave', 'step-retire', '2026-12-21T02:00:00.000Z');
    const rec = reconcileArchitecturalTransitions(repo, { mergedSlug: 'step-retire', mergedTaskKind: 'consolidate', mergedNetLines: -30, now: '2026-12-21T03:00:00.000Z' });
    expect(rec.reconciled.map((x) => x.id)).toEqual(['mig-wave']);
    expect(getArchitecturalTransition(repo, 'mig-wave')?.status).toBe('reconciled');

    // Expiry and cancel lifecycle
    declareArchitecturalTransition(repo, { id: 'exp-w', reason: 'ttl', scopeGlobs: ['src/**'], now: '2026-12-20T00:00:00.000Z', expiresAt: '2026-12-21T00:00:00.000Z' });
    expect(reconcileArchitecturalTransitions(repo, { now: '2026-12-22T00:00:00.000Z' }).expired.map((x) => x.id)).toEqual(['exp-w']);
    declareArchitecturalTransition(repo, { id: 'can-w', reason: 'abort', scopeGlobs: ['src/**'], now: '2026-12-20T00:00:00.000Z' });
    expect(cancelArchitecturalTransition(repo, 'can-w', '2026-12-21T00:00:00.000Z')?.status).toBe('cancelled');
  });
});
