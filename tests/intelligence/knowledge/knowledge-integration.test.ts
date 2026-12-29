import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { runCli } from '../../../src/cli.js';
import { DEFAULT_CONFIG } from '../../../src/config.js';
import { getForgeLogRelPath, runForgeTask } from '../../../src/execution/forge/forge.js';
import { withStateDb } from '../../../src/infrastructure/database/state-db.js';
import {
  auditKnowledgeStore,
  buildForgeKnowledgeContextBlock,
  DEFAULT_FORGE_KNOWLEDGE_MIN_SCORE,
  DEFAULT_MAX_KNOWLEDGE_BODY_CHARS,
  saveDiscardPitfallCard,
  saveKnowledgeCard,
  searchKnowledgeCards,
} from '../../../src/intelligence/knowledge/knowledge-store.js';
import { lintSpecMarkdown, resolveTargetSubsystems } from '../../../src/governance/protocol/spec-lint.js';
import type { CrucibleConfig } from '../../../src/types.js';
import { discardWorktree, startWorktree } from '../../../src/execution/worktree/worktree.js';
import { cleanupTempDirs, createCachedGitRepoFactory } from '../../helpers/git-repo-fixture.js';

const tempDirs: string[] = [];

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

function buildBaseConfig(): CrucibleConfig {
  return {
    ...structuredClone(DEFAULT_CONFIG),
    verifyCommands: [{ name: 'test', command: 'node -e "process.exit(0)"' }],
  };
}

const baseRepoFactory = createCachedGitRepoFactory({
  prefix: 'crucible-krag-',
  userName: 'Test',
  userEmail: 'test@local',
  populate: (root) => {
    writeFiles(root, {
      'crucible.config.json': JSON.stringify(buildBaseConfig(), null, 2),
      '.gitignore': '.crucible-runtime/\n',
      'src/app.ts': 'export const app = 1;\n',
    });
  },
});

async function initRepo(extraFiles: Record<string, string> = {}): Promise<{ root: string; config: CrucibleConfig }> {
  const root = await baseRepoFactory.cloneRepo({ linkNodeModules: false });
  tempDirs.push(root);
  if (Object.keys(extraFiles).length > 0) {
    writeFiles(root, extraFiles);
    git(root, 'add', '.');
    git(root, 'commit', '-q', '-m', 'add extra files');
  }
  return { root, config: buildBaseConfig() };
}

async function execCli(cwd: string, argv: string[], extraDeps: Parameters<typeof runCli>[1] = {}) {
  let out = '';
  let err = '';
  const code = await runCli(argv, {
    cwd,
    armWatchdog: () => {},
    writeOut: (t) => { out += t; },
    writeErr: (t) => { err += t; },
    ...extraDeps,
  });
  return { code, out, err };
}

afterEach(() => {
  cleanupTempDirs(tempDirs);
});

afterAll(() => baseRepoFactory.dispose());

describe('buildForgeKnowledgeContextBlock', () => {
  it('returns fresh/unanchored hits within maxChars, excludes stale/deprecated/auto by default, tolerates globs, and returns null on miss', async () => {
    const { root } = await initRepo({
      'src/auth/token.ts': 'export const token = 1;\n',
      'src/db/wal.ts': 'export const wal = 1;\n',
    });

    expect(buildForgeKnowledgeContextBlock({
      repoRoot: root,
      specContent: '# Spec: empty\n\n## Goal\nDo work.\n',
    })).toBeNull();

    saveKnowledgeCard({
      repoRoot: root, id: 'fresh-auth', title: 'Token Validation Rule', kind: 'convention',
      feature: 'auth', anchors: ['src/auth/token.ts'], body: 'Validate expiry before refresh.',
    });
    saveKnowledgeCard({
      repoRoot: root, id: 'unanchored-auth', title: 'Auth Retry Note', kind: 'pitfall',
      body: 'Avoid infinite auth token refresh loops.',
    });
    saveKnowledgeCard({
      repoRoot: root, id: 'auto-token-echo', title: 'Auto Token Spec Echo', kind: 'decision',
      feature: 'auth', tags: ['auto'], anchors: ['src/auth/token.ts'], body: 'Token refresh spec echo.',
    });
    saveKnowledgeCard({
      repoRoot: root, id: 'tagged-auto-note', title: 'Tagged Auto Note', kind: 'pitfall',
      feature: 'auth', tags: ['auto'], anchors: ['src/auth/token.ts'], body: 'Token tagged auto note.',
    });
    saveKnowledgeCard({
      repoRoot: root, id: 'stale-wal', title: 'Stale Token Note', kind: 'pitfall',
      anchors: ['src/db/wal.ts'], body: 'Stale token handling note.',
    });
    saveKnowledgeCard({
      repoRoot: root, id: 'deprecated-auth', title: 'Old Token Note', kind: 'decision',
      status: 'deprecated', anchors: ['src/auth/token.ts'], body: 'Deprecated token rule.',
    });
    writeFiles(root, { 'src/db/wal.ts': 'export const wal = 2;\n' });

    const block = buildForgeKnowledgeContextBlock({
      repoRoot: root,
      specContent: '# Spec: token-fix\n- **Feature:** auth\n\n## Goal\nFix token refresh loop.\n',
      targetPaths: ['src/auth/token.ts', 'src/auth/*.ts'],
      limit: 5,
    });
    expect(block).not.toBeNull();
    expect(block!.cardIds).toEqual(['fresh-auth', 'unanchored-auth']);
    expect(block!.hitCount).toBe(2);
    expect(block!.skippedStale).toBe(1);
    expect(block!.skippedDeprecated).toBe(1);
    expect(block!.skippedAuto).toBe(2);
    expect(block!.injectedCards).toEqual([
      { id: 'fresh-auth', freshness: 'fresh', anchorOverlapCount: 1, anchorCount: 1, isAuto: false },
      { id: 'unanchored-auth', freshness: 'unanchored', anchorOverlapCount: 0, anchorCount: 0, isAuto: false },
    ]);
    expect(block!.markdown).toContain('## Relevant Knowledge Cards');
    expect(block!.charCount).toBe(block!.markdown.length);

    // Explicit includeAuto: true still allows opt-in retrieval, and searchKnowledgeCards keeps auto-* searchable
    const withAuto = buildForgeKnowledgeContextBlock({
      repoRoot: root,
      specContent: '# Spec: token-fix\n- **Feature:** auth\n\n## Goal\nFix token refresh loop.\n',
      targetPaths: ['src/auth/token.ts'],
      includeAuto: true,
      limit: 5,
    });
    expect(withAuto!.skippedAuto).toBe(0);
    expect(withAuto!.injectedCards.some((c) => c.id === 'auto-token-echo' && c.isAuto)).toBe(true);
    expect(searchKnowledgeCards({ repoRoot: root, query: 'echo' }).hits.map((h) => h.card.id)).toEqual(['auto-token-echo']);

    const bounded = buildForgeKnowledgeContextBlock({
      repoRoot: root,
      specContent: '# Spec: token-fix\n\n## Goal\nFix token refresh.\n',
      targetPaths: ['src/auth/token.ts'],
      maxChars: 140,
      limit: 1,
    });
    expect(bounded).not.toBeNull();
    expect(bounded!.markdown.length).toBeLessThanOrEqual(140);
    expect(bounded!.cardIds).toEqual(['fresh-auth']);

    // Auto-only match returns null by default
    saveKnowledgeCard({
      repoRoot: root, id: 'auto-shader-only', title: 'Auto Shader Echo', kind: 'decision',
      tags: ['auto'], body: 'Render shader mesh guidance.',
    });
    expect(buildForgeKnowledgeContextBlock({
      repoRoot: root,
      specContent: '# Spec: unrelated\n\n## Goal\nRender shader mesh.\n',
      targetPaths: ['scripts/shader.glsl'],
    })).toBeNull();
  });
});

describe('Forge Surgeon knowledge injection', () => {
  it('injects between ontology and context-pack, logs summary, respects noKnowledge, and stays fail-safe', async () => {
    const { root, config } = await initRepo({
      'src/billing/calc.ts': 'export const calc = () => 1;\n',
      'docs/ontology/billing.md': [
        '# Ontology: Billing',
        '- **Status:** active',
        '- **AppliesTo:** src/billing/**',
        '## Invariants',
        '- [blocking] `BILL_INV_1` | Always round with integer cents.',
      ].join('\n'),
      'specs/bill-fix.md': [
        '# Specification: bill-fix',
        '- **Feature:** billing',
        '- **Complexity:** simple',
        '',
        '## Goal',
        'Fix billing rounding pitfall.',
        '',
        '## Target Scope',
        '- `src/billing/calc.ts`',
        '',
        '## Acceptance Criteria',
        '- Passes tests.',
      ].join('\n'),
    });
    saveKnowledgeCard({
      repoRoot: root,
      id: 'rounding-pitfall',
      title: 'Cents Rounding Pitfall',
      kind: 'pitfall',
      feature: 'billing',
      anchors: ['src/billing/calc.ts'],
      body: 'Never use float division before Math.round.',
    });
    saveKnowledgeCard({
      repoRoot: root,
      id: 'auto-billing-echo',
      title: 'Auto Billing Spec Echo',
      kind: 'decision',
      feature: 'billing',
      tags: ['auto'],
      anchors: ['src/billing/calc.ts'],
      body: 'Frozen auto billing echo.',
    });
    git(root, 'add', '.');
    git(root, 'commit', '-m', 'add spec ontology and card');

    const prompts: Record<string, string> = {};
    const phases: string[] = [];
    const runMock = (noKnowledge: boolean) =>
      runForgeTask({
        repoRoot: root,
        slug: 'bill-fix',
        config,
        noKnowledge,
        progressMode: 'phase',
        onProgress: (line) => { if (!noKnowledge) phases.push(line); },
        surgeonFn: async (req) => {
          prompts[noKnowledge ? 'off' : 'on'] = req.prompt;
          writeFiles(req.worktreePath, { 'src/billing/calc.ts': `export const calc = () => ${noKnowledge ? 3 : 2};\n` });
          return { summary: 'updated calc', filesTouched: ['src/billing/calc.ts'], conversationId: 'conv-1' };
        },
      });

    await runMock(false);
    const promptOn = prompts['on']!;
    const ontIdx = promptOn.indexOf('## Workspace Ontology');
    const knIdx = promptOn.indexOf('## Relevant Knowledge Cards');
    const cpIdx = promptOn.indexOf('## Auto Context Pack');
    expect(ontIdx).toBeGreaterThan(-1);
    expect(knIdx).toBeGreaterThan(ontIdx);
    expect(cpIdx).toBeGreaterThan(knIdx);
    expect(promptOn).toContain('rounding-pitfall: Cents Rounding Pitfall');
    expect(promptOn).not.toContain('auto-billing-echo');
    expect(phases.some((p) => p.includes('[knowledge] injected 1 card(s): rounding-pitfall'))).toBe(true);
    const forgeLogOn = fs.readFileSync(path.join(root, getForgeLogRelPath('bill-fix')), 'utf8');
    expect(forgeLogOn).toMatch(/\[knowledge\] injected 1 card\(s\): rounding-pitfall \(\d+ chars, skippedStale=0, skippedAuto=1\)/);
    const telemetryLinesOn = forgeLogOn.split(/\r?\n/).filter((l) => l.includes('[knowledge-telemetry]'));
    expect(telemetryLinesOn).toHaveLength(1);
    expect(JSON.parse(telemetryLinesOn[0]!.split('[knowledge-telemetry] ')[1]!)).toMatchObject({
      cards: [{ id: 'rounding-pitfall', isAuto: false, anchorOverlapCount: 1, freshness: 'fresh' }],
      skippedStale: 0,
      skippedDeprecated: 0,
      skippedAuto: 1,
      targetPathCount: 1,
    });

    await runMock(true);
    expect(prompts['off']).not.toContain('## Relevant Knowledge Cards');
    const forgeLogAfterOff = fs.readFileSync(path.join(root, getForgeLogRelPath('bill-fix')), 'utf8');
    expect(forgeLogAfterOff.split(/\r?\n/).filter((l) => l.includes('[knowledge-telemetry]'))).toHaveLength(1);

    // Fail-safe with malformed knowledge file + missing directory
    writeFiles(root, { 'docs/knowledge/broken.md': 'not valid markdown at all\n' });
    fs.rmSync(path.join(root, 'docs', 'knowledge', 'rounding-pitfall.md'));
    await expect(runMock(false)).resolves.toMatchObject({ canMerge: true });
  });
});

describe('Discard Pitfall Capture', () => {
  it('filters/caps anchors, handles duplicate suffixes, enforces 1200-char body cap, and audits cleanly', async () => {
    const fileEntries: Record<string, string> = {};
    const requested: string[] = [];
    for (let i = 9; i >= 0; i -= 1) {
      const rel = `src/mod-${i}.ts`;
      fileEntries[rel] = `export const m${i} = ${i};\n`;
      requested.push(rel);
    }
    requested.push('src/deleted.ts', '../outside.ts', 'src/mod-0.ts');
    const { root } = await initRepo(fileEntries);

    const first = saveDiscardPitfallCard({
      repoRoot: root,
      slug: 'dup-task',
      reason: 'A'.repeat(1500),
      changedFiles: requested,
      discardReportPath: 'docs/discards/20261206-0000-dup-task.md',
      feature: 'core',
    });
    expect(first.card.id).toBe('pitfall-dup-task');
    expect(first.card.kind).toBe('pitfall');
    expect(first.card.anchors).toHaveLength(8);
    expect(first.card.anchors).toEqual([...new Set(requested.filter((f) => f.startsWith('src/mod-')))].sort().slice(0, 8));
    expect(first.card.bodyChars).toBeLessThanOrEqual(DEFAULT_MAX_KNOWLEDGE_BODY_CHARS);
    expect(first.freshness).toBe('fresh');

    const second = saveDiscardPitfallCard({ repoRoot: root, slug: 'dup-task', reason: 'Second fail' });
    const third = saveDiscardPitfallCard({ repoRoot: root, slug: 'dup-task', reason: 'Third fail' });
    expect(second.card.id).toBe('pitfall-dup-task-2');
    expect(third.card.id).toBe('pitfall-dup-task-3');
    expect(auditKnowledgeStore({ repoRoot: root, strict: true }).passed).toBe(true);
  });

  it('records discards in SQLite DB by default and only commits pitfall cards when saveKnowledge is true', async () => {
    const { root, config } = await initRepo({
      'specs/bad-one.md': '# Spec: bad-one\n- **Feature:** core\n- **Subsystem:** engine\n\n## Target Scope\n- `src/app.ts`\n',
      'specs/bad-two.md': '# Spec: bad-two\n\n## Target Scope\n- `src/app.ts`\n',
    });

    // Default discard stores in SQLite DB + .crucible-runtime/discards/ without polluting Git docs/knowledge/
    await startWorktree({ repoRoot: root, slug: 'bad-two', config });
    const resDefault = await discardWorktree({ repoRoot: root, slug: 'bad-two', reason: 'Stored in DB only' });
    expect(resDefault.knowledgeCardPath).toBeUndefined();
    expect(resDefault.discardReportPath.startsWith('.crucible-runtime/discards/')).toBe(true);
    expect(fs.existsSync(path.join(root, resDefault.discardReportPath))).toBe(true);
    expect(fs.existsSync(path.join(root, 'docs', 'knowledge', 'pitfall-bad-two.md'))).toBe(false);
    expect(git(root, 'status', '--short')).toBe('');
    const dbDiscards = withStateDb(root, (db) => db.listDiscardRecords({ slug: 'bad-two' }));
    expect(dbDiscards.length).toBe(1);
    expect(dbDiscards[0]?.reason).toBe('Stored in DB only');

    // Explicit saveKnowledge: true creates & commits pitfall card in docs/knowledge/
    const wt1 = await startWorktree({ repoRoot: root, slug: 'bad-one', config });
    writeFiles(wt1.worktreePath, {
      'src/app.ts': 'export const app = 99;\n',
      'src/worktree-only.ts': 'export const only = true;\n',
    });
    git(wt1.worktreePath, 'add', '.');
    git(wt1.worktreePath, 'commit', '-m', 'failed attempt');

    const res1 = await discardWorktree({
      repoRoot: root,
      slug: 'bad-one',
      reason: 'Worktree-only abstraction broke imports',
      saveKnowledge: true,
    });
    expect(res1.knowledgeCardPath).toBe('docs/knowledge/pitfall-bad-one.md');
    expect(res1.discardReportPath.startsWith('.crucible-runtime/discards/')).toBe(true);
    const committedFiles = git(root, 'show', '--pretty=', '--name-only', 'HEAD').split(/\r?\n/);
    expect(committedFiles).toContain('docs/knowledge/pitfall-bad-one.md');

    const cardText = fs.readFileSync(path.join(root, 'docs', 'knowledge', 'pitfall-bad-one.md'), 'utf8');
    expect(cardText).toContain('`src/app.ts`');
    expect(cardText).not.toContain('worktree-only.ts');
    expect(auditKnowledgeStore({ repoRoot: root, strict: true }).passed).toBe(true);
  });
});

describe('CLI flag wiring and help text', () => {
  it('wires --no-knowledge (run), --save-knowledge (cancel), and help text', async () => {
    const { root } = await initRepo({
      'src/item.ts': 'export const item = 1;\n',
      'specs/cli-disc.md': '# Spec: cli-disc\n\n## Target Scope\n- `src/item.ts`\n',
      'specs/cli-optout.md': '# Spec: cli-optout\n\n## Target Scope\n- `src/item.ts`\n',
    });
    saveKnowledgeCard({
      repoRoot: root, id: 'item-tip', title: 'Item Tip', kind: 'convention',
      anchors: ['src/item.ts'], body: 'Keep item pure.',
    });
    git(root, 'add', '.');
    git(root, 'commit', '-m', 'add spec and card');

    const help = await execCli(root, ['--help']);
    expect(help.code).toBe(0);
    expect(help.out).toMatch(/run .*--no-knowledge/);
    expect(help.out).toMatch(/cancel .*--save-knowledge/);
    expect(help.out).not.toContain('spec generate');

    const forgeCalls: Array<boolean | undefined> = [];
    const mockForge: typeof runForgeTask = async (p) => {
      forgeCalls.push(p.noKnowledge);
      return {
        slug: p.slug,
        worktreePath: root,
        surgeonSummary: 'ok',
        verification: { targetDir: root, passed: true, productionFiles: 1, productionLines: 1, maxProductionLines: 0, steps: [] },
        trial: null,
        canMerge: true,
        digest: 'PASS',
      };
    };
    await execCli(root, ['run', 'cli-disc', '--no-knowledge', '--repo', root], { runForge: mockForge });
    await execCli(root, ['run', 'cli-disc', '--repo', root], { runForge: mockForge });
    expect(forgeCalls).toEqual([true, undefined]);

    await startWorktree({ repoRoot: root, slug: 'cli-disc' });
    const discRes = await execCli(root, ['cancel', 'cli-disc', '--reason', 'CLI pitfall capture', '--save-knowledge', '--repo', root]);
    expect(discRes.code).toBe(0);
    expect(discRes.out).toContain('Knowledge card saved to docs/knowledge/pitfall-cli-disc.md');
    expect(fs.existsSync(path.join(root, 'docs', 'knowledge', 'pitfall-cli-disc.md'))).toBe(true);

    await startWorktree({ repoRoot: root, slug: 'cli-optout' });
    const optOutRes = await execCli(root, ['cancel', 'cli-optout', '--reason', 'Opt out pitfall', '--no-save-knowledge', '--repo', root]);
    expect(optOutRes.code).toBe(0);
    expect(optOutRes.out).not.toContain('Knowledge card saved');
    expect(fs.existsSync(path.join(root, 'docs', 'knowledge', 'pitfall-cli-optout.md'))).toBe(false);
  });
});

describe('Subsystem scoping in resolveTargetSubsystems, Forge, and Spec Generator', () => {
  it('resolves explicit or glob-matched subsystems without cross-prefix false positives or cost.artifacts leakage', () => {
    const config: CrucibleConfig = {
      ...structuredClone(DEFAULT_CONFIG),
      subsystems: [
        { id: 'atmosphere', globs: ['assets/shaders/atmosphere*'] },
        { id: 'flora', globs: ['assets/shaders/flora*', 'scripts/flora/**'] },
        { id: 'terrain-rocks', globs: ['assets/shaders/karst*'] },
      ],
      cost: { artifacts: [{ id: 'billing-bucket', globs: ['assets/**'] }] },
    };

    expect(resolveTargetSubsystems({
      config,
      explicitSubsystem: 'nature-water',
      targetPaths: ['assets/shaders/karst.gdshader'],
    })).toEqual(['nature-water']);

    expect(resolveTargetSubsystems({
      config,
      targetPaths: ['assets/shaders/karst.gdshader', './scripts/flora/scatter.ts'],
    })).toEqual(['flora', 'terrain-rocks']);

    expect(resolveTargetSubsystems({
      config,
      targetPaths: ['assets/shaders/karst.gdshader'],
    })).toEqual(['terrain-rocks']);

    expect(resolveTargetSubsystems({
      targetPaths: ['assets/shaders/karst.gdshader'],
    })).toEqual([]);
  });

  it('excludes cross-subsystem and low-score noise while retaining unscoped/exact-anchored cards across Forge and Spec Generator', async () => {
    const { root, config } = await initRepo({
      'assets/shaders/karst.gdshader': 'shader_type spatial;\n',
      'assets/shaders/atmosphere_sky.gdshader': 'shader_type sky;\n',
      'assets/shaders/water_ripples.gdshader': 'shader_type spatial;\n',
      'scripts/flora/scatter.ts': 'export const scatter = 1;\n',
      'specs/karst-pass.md': [
        '# Specification: karst-pass',
        '- **Complexity:** simple',
        '',
        '## Goal',
        'Adjust karst shader slope blending.',
        '',
        '## Target Scope',
        '- `assets/shaders/karst.gdshader`',
      ].join('\n'),
      'specs/flora-skip.md': [
        '# Specification: flora-skip',
        '- **Subsystem:** flora',
        '- **Complexity:** simple',
        '',
        '## Goal',
        'Tune flora placement.',
        '',
        '## Target Scope',
        '- `scripts/flora/scatter.ts`',
      ].join('\n'),
    });
    config.subsystems = [
      { id: 'terrain-rocks', globs: ['assets/shaders/karst*'] },
      { id: 'atmosphere', globs: ['assets/shaders/atmosphere*'] },
      { id: 'nature-water', globs: ['assets/shaders/water*'] },
      { id: 'flora', globs: ['scripts/flora/**'] },
    ];
    writeFiles(root, { 'crucible.config.json': JSON.stringify(config, null, 2) });

    saveKnowledgeCard({
      repoRoot: root, id: 'atmo-noise', title: 'Atmosphere Shader Blending', kind: 'convention',
      subsystem: 'atmosphere', anchors: ['assets/shaders/atmosphere_sky.gdshader'], body: 'Karst slope blending note for sky.',
    });
    saveKnowledgeCard({
      repoRoot: root, id: 'water-exact', title: 'Water Ripples', kind: 'pitfall',
      subsystem: 'nature-water', anchors: ['assets/shaders/karst.gdshader'], body: 'Exact shared file caveat.',
    });
    saveKnowledgeCard({
      repoRoot: root, id: 'global-shader', title: 'Karst Shader Rule', kind: 'convention',
      tags: ['karst'], body: 'Global karst precision guidelines.',
    });
    saveKnowledgeCard({
      repoRoot: root, id: 'weak-terrain', title: 'Unrelated Mesh Note', kind: 'decision',
      subsystem: 'terrain-rocks', body: 'Mentions slope once without hitting minScore.',
    });
    git(root, 'add', '.');
    git(root, 'commit', '-m', 'add subsystem knowledge fixtures');

    const block = buildForgeKnowledgeContextBlock({
      repoRoot: root,
      specContent: '# Spec: karst\n\n## Goal\nAdjust karst shader slope blending.\n',
      targetPaths: ['assets/shaders/karst.gdshader'],
      subsystems: ['terrain-rocks'],
    });
    expect(block).not.toBeNull();
    expect(block!.cardIds).toEqual(['water-exact', 'global-shader']);
    expect(block!.scopedSubsystems).toEqual(['terrain-rocks']);

    // Forge logs subsystems + telemetry on inject and emits cards:[] when scoped search yields 0 hits
    await runForgeTask({
      repoRoot: root,
      slug: 'karst-pass',
      config,
      surgeonFn: async (req) => {
        writeFiles(req.worktreePath, { 'assets/shaders/karst.gdshader': 'shader_type spatial;\n// v2\n' });
        return { summary: 'updated karst', filesTouched: ['assets/shaders/karst.gdshader'], conversationId: 'conv-k1' };
      },
    });
    const karstLog = fs.readFileSync(path.join(root, getForgeLogRelPath('karst-pass')), 'utf8');
    expect(karstLog).toMatch(
      /\[knowledge\] injected 2 card\(s\): water-exact, global-shader \(\d+ chars, skippedStale=0, skippedAuto=0, subsystems=terrain-rocks\)/,
    );
    const karstTelLine = karstLog.split(/\r?\n/).find((l) => l.includes('[knowledge-telemetry]'));
    expect(karstTelLine).toBeDefined();
    expect(JSON.parse(karstTelLine!.split('[knowledge-telemetry] ')[1]!)).toEqual({
      cards: [
        { id: 'water-exact', freshness: 'fresh', anchorOverlapCount: 1, anchorCount: 1, isAuto: false },
        { id: 'global-shader', freshness: 'unanchored', anchorOverlapCount: 0, anchorCount: 0, isAuto: false },
      ],
      skippedStale: 0,
      skippedDeprecated: 0,
      skippedAuto: 0,
      targetPathCount: 1,
    });

    await runForgeTask({
      repoRoot: root,
      slug: 'flora-skip',
      config,
      surgeonFn: async (req) => {
        writeFiles(req.worktreePath, { 'scripts/flora/scatter.ts': 'export const scatter = 2;\n' });
        return { summary: 'updated flora', filesTouched: ['scripts/flora/scatter.ts'], conversationId: 'conv-f1' };
      },
    });
    const floraLog = fs.readFileSync(path.join(root, getForgeLogRelPath('flora-skip')), 'utf8');
    expect(floraLog).toContain(
      '[knowledge] skipped (no relevant cards; subsystems=flora)',
    );
    const floraTelLine = floraLog.split(/\r?\n/).find((l) => l.includes('[knowledge-telemetry]'));
    expect(floraTelLine).toBeDefined();
    expect(JSON.parse(floraTelLine!.split('[knowledge-telemetry] ')[1]!)).toEqual({
      cards: [],
      skippedStale: 0,
      skippedDeprecated: 0,
      skippedAuto: 0,
      targetPathCount: 1,
    });
  });
});
