import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runBlindTrial } from '../../../src/verification/blind/blind-engine.js';
import { buildAuditBundle } from '../../../src/verification/review/bundle-builder.js';
import { runCli, VALUE_FLAGS } from '../../../src/cli.js';
import { DEFAULT_CONFIG, loadConfig } from '../../../src/config.js';
import { runForgeTask } from '../../../src/execution/forge/forge.js';
import {
  auditOntologyCatalog,
  buildOntologyPromptBlock,
  buildWorkspaceOntologyPromptBlock,
  computeResolvedOntologyHash,
  DEFAULT_MAX_CHECKS_PER_DOMAIN,
  DEFAULT_MAX_CONCEPTS_PER_DOMAIN,
  DEFAULT_MAX_INVARIANTS_PER_DOMAIN,
  DEFAULT_MAX_PLAYBOOK_ENTRIES,
  DEFAULT_ONTOLOGY_DIR,
  DEFAULT_ONTOLOGY_PROMPT_MAX_CHARS,
  doesPathOrGlobMatchGlob,
  filterE2eObservableOntologyChecks,
  loadOntologyCatalog,
  loadOntologyPlaybookEntries,
  parseOntologyMarkdown,
  resolveOntologyConfig,
  resolveOntologyForPaths,
  resolveOrCreateOntologyDomain,
  scaffoldOntologyMarkdown,
  upsertOntologyEntries,
  VALID_ONTOLOGY_STATUSES,
} from '../../../src/governance/ontology/ontology-catalog.js';
import {
  formatAuditDiffScopeRules,
  formatAuditOntologyCriteriaSection,
  formatAuditOntologyVerdictRules,
  formatConsensusOntologyVotingRules,
  resolveReviewOntologyCriteria,
} from '../../../src/governance/ontology/ontology-eval-criteria.js';
import type { RunnerRegistry } from '../../../src/execution/runners/process-runner.js';
import { getStateDbPath, withStateDb } from '../../../src/infrastructure/database/state-db.js';
import type { CrucibleConfig } from '../../../src/types.js';
import { acceptWorktree, discardWorktree, isAllowedRootTaskArtifact, startWorktree } from '../../../src/execution/worktree/worktree.js';

const tempDirs: string[] = [];
const mkTempDir = (prefix = 'crucible-ontology-'): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};

function detachLinks(dir: string): void {
  if (!fs.existsSync(dir)) return;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isSymbolicLink()) {
      try { fs.unlinkSync(full); } catch { try { fs.rmdirSync(full); } catch { /* ignore */ } }
    } else if (entryIsDir(ent)) {
      detachLinks(full);
    }
  }
}
const entryIsDir = (ent: fs.Dirent): boolean => ent.isDirectory();

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    detachLinks(dir);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

function writeFiles(root: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'core.autocrlf=false', ...args], { cwd, encoding: 'utf8', windowsHide: true }).trim();
}

function initRepo(extraConfig?: Partial<CrucibleConfig>, extraFiles?: Record<string, string>): { root: string; config: CrucibleConfig } {
  const root = mkTempDir();
  git(root, 'init', '-b', 'main');
  git(root, 'config', 'user.name', 'Test');
  git(root, 'config', 'user.email', 'test@local');
  git(root, 'config', 'core.autocrlf', 'false');
  const config: CrucibleConfig = {
    ...structuredClone(DEFAULT_CONFIG),
    verifyCommands: [{ name: 'test', command: 'node -e "process.exit(0)"' }],
    ...extraConfig,
  };
  writeFiles(root, {
    'crucible.config.json': JSON.stringify(config, null, 2),
    '.gitignore': '.crucible-runtime/\n',
    'src/combat/damage.ts': 'export const dmg = 10;\n',
    ...(extraFiles ?? {}),
  });
  git(root, 'add', '.');
  git(root, 'commit', '-m', 'init');
  return { root, config };
}

describe('workspace ontology core', () => {
  it('validates ontology config in loadConfig and resolveOntologyConfig', () => {
    const root = mkTempDir();
    const validCfg = {
      ...structuredClone(DEFAULT_CONFIG),
      rules: {
        dir: 'docs/domain-ontology',
        maxConceptsPerDomain: 10,
        maxInvariantsPerDomain: 8,
        maxChecksPerDomain: 6,
        maxPlaybookEntries: 12,
        maxPromptChars: 1200,
        autoInjectRun: true,
        autoInjectE2e: false,
      },
    };
    writeFiles(root, { 'crucible.config.json': JSON.stringify(validCfg) });
    const loaded = loadConfig(root);
    expect(loaded.rules).toEqual(validCfg.rules);
    expect([
      DEFAULT_MAX_CONCEPTS_PER_DOMAIN,
      DEFAULT_MAX_INVARIANTS_PER_DOMAIN,
      DEFAULT_MAX_CHECKS_PER_DOMAIN,
      DEFAULT_MAX_PLAYBOOK_ENTRIES,
      DEFAULT_ONTOLOGY_PROMPT_MAX_CHARS,
    ]).toEqual([0, 0, 0, 0, 0]);
    expect(resolveOntologyConfig()).toMatchObject({
      dir: DEFAULT_ONTOLOGY_DIR,
      maxConceptsPerDomain: 0,
      maxInvariantsPerDomain: 0,
      maxChecksPerDomain: 0,
      maxPlaybookEntries: 0,
      maxPromptChars: 0,
    });
    expect(VALID_ONTOLOGY_STATUSES).toEqual(['active', 'draft', 'deprecated']);

    const unboundedCfg = {
      maxConceptsPerDomain: 0,
      maxInvariantsPerDomain: 0,
      maxChecksPerDomain: 0,
      maxPlaybookEntries: 0,
      maxPromptChars: 0,
    };
    writeFiles(root, { 'crucible.config.json': JSON.stringify({ ...structuredClone(DEFAULT_CONFIG), rules: unboundedCfg }) });
    expect(loadConfig(root).rules).toEqual(unboundedCfg);
    expect(resolveOntologyConfig(unboundedCfg)).toMatchObject(unboundedCfg);
    expect(resolveOntologyConfig({ maxPromptChars: 200 }).maxPromptChars).toBe(200);

    const invalidCases: Array<{ name: string; rules: unknown }> = [
      { name: 'non-object', rules: 'bad' },
      { name: 'runtime dir', rules: { dir: '.crucible-runtime/ont' } },
      { name: 'parent escape', rules: { dir: '../outside' } },
      { name: 'maxConcepts < 0', rules: { maxConceptsPerDomain: -1 } },
      { name: 'maxInvariants < 0', rules: { maxInvariantsPerDomain: -1 } },
      { name: 'maxChecks < 0', rules: { maxChecksPerDomain: -1 } },
      { name: 'maxPlaybook < 0', rules: { maxPlaybookEntries: -1 } },
      { name: 'maxPromptChars < 0', rules: { maxPromptChars: -1 } },
      { name: 'maxPromptChars === 1', rules: { maxPromptChars: 1 } },
      { name: 'maxPromptChars === 199', rules: { maxPromptChars: 199 } },
      { name: 'non-boolean autoInjectForge', rules: { autoInjectRun: 'yes' } },
    ];
    for (const tc of invalidCases) {
      writeFiles(root, { 'crucible.config.json': JSON.stringify({ ...structuredClone(DEFAULT_CONFIG), rules: tc.rules }) });
      expect(() => loadConfig(root), tc.name).toThrow();
      if (typeof tc.rules === 'object' && tc.rules !== null && !('autoInjectRun' in tc.rules)) {
        expect(() => resolveOntologyConfig(tc.rules as never), `resolve:${tc.name}`).toThrow();
      }
    }
  });

  it('parses Crucible header bullets and YAML frontmatter with CRLF, fences, all 5 sections, and diagnostics', () => {
    const bulletMd = [
      '# Ontology: Combat Mechanics\r',
      '- **Status:** `active`\r',
      '- **AppliesTo:** `src/combat/**`, `tests/combat/*.test.ts`\r',
      '- **Rubrics:** `combat.*`\r',
      '```markdown\r',
      '- `FakeTerm` | ignored inside fence\r',
      '- [blocking] `FAKE_INV` | ignored inside fence\r',
      '```\r',
      '## Domain Concepts (用語)\r',
      '- `HitStop` | Brief pause on melee impact.\r',
      '## Invariants\r',
      '- [blocking] `COMB_INV_1` | Damage cannot be negative.\r',
      '- [advisory] `COMB_INV_2` | Prefer integer frame counts.\r',
      '## Quality Checks\r',
      '- [blocking] `COMB_CHK_1` | Hit triggers HitStop | evidence: `logs/hit.json`\r',
      '## Metrics\r',
      '- `hit_latency_ms` | <= 16 | unit: ms | source: `perf.json`\r',
      '## Playbook\r',
      '- [DEAD_END] `timer-drift` | setTimeout drifted across frames.\r',
      '- [WORKED] `fixed-step` | Fixed timestep kept hit-stop exact.\r',
    ].join('\n');

    const res1 = parseOntologyMarkdown('combat', 'docs/ontology/combat.md', bulletMd);
    expect(res1.errors).toEqual([]);
    expect(res1.document.title).toBe('Combat Mechanics');
    expect(res1.document.status).toBe('active');
    expect(res1.document.appliesTo).toEqual(['src/combat/**', 'tests/combat/*.test.ts']);
    expect(res1.document.rubricRefs).toEqual(['combat.*']);
    expect(res1.document.concepts).toEqual([{ term: 'HitStop', definition: 'Brief pause on melee impact.', line: 10 }]);
    expect(res1.document.invariants).toHaveLength(2);
    expect(res1.document.invariants[0]!.blocking).toBe(true);
    expect(res1.document.invariants[1]!.blocking).toBe(false);
    expect(res1.document.checks).toEqual([{ id: 'COMB_CHK_1', criterion: 'Hit triggers HitStop', blocking: true, evidenceHint: 'logs/hit.json' }]);
    expect(res1.document.metricTargets).toEqual([{ key: 'hit_latency_ms', operator: '<=', target: 16, unit: 'ms', source: 'perf.json' }]);
    expect(res1.document.playbook).toHaveLength(2);

    const fmMd = [
      '---',
      'title: Auth Domain',
      'status: draft',
      'appliesTo:',
      '  - src/auth/**',
      '  - src/session/*.ts',
      'rubricRefs: [auth.login]',
      '---',
      '## Invariants',
      '- `AUTH_INV_1` | Tokens must expire.',
    ].join('\n');
    const res2 = parseOntologyMarkdown('auth', 'docs/ontology/auth.md', fmMd);
    expect(res2.errors).toEqual([]);
    expect(res2.document.title).toBe('Auth Domain');
    expect(res2.document.status).toBe('draft');
    expect(res2.document.appliesTo).toEqual(['src/auth/**', 'src/session/*.ts']);
    expect(res2.document.rubricRefs).toEqual(['auth.login']);
    expect(res2.document.invariants[0]!.blocking).toBe(true);

    const badMd = [
      '# Bad Ontology',
      '- **Status:** broken',
      '- **AppliesTo:** ../secret/**, /abs/path',
      '## Concepts',
      '- `Dup` | First',
      '- `Dup` | Second',
      '- `MissingPipe`',
      '## Invariants',
      '- [blocking] `INV_1` | First',
      '- `INV_1` | Duplicate',
      '- [blocking] `bad` | ',
      '## Quality Checks',
      '- [blocking] `CHK_1` | One',
      '- `CHK_1` | Dup',
      '- [blocking] broken-check',
      '## Metrics',
      '- `fps` | >= 60',
      '- `fps` | >= 30',
      '- `fps` | invalid-op',
      '## Playbook',
      '- [UNKNOWN] `ref` | bad kind',
    ].join('\n');
    const badRes = parseOntologyMarkdown('bad', 'docs/ontology/bad.md', badMd);
    const codes = badRes.errors.map((e) => e.code);
    for (const expectedCode of [
      'INVALID_STATUS',
      'UNSAFE_APPLIES_TO_GLOB',
      'MALFORMED_CONCEPT',
      'MALFORMED_INVARIANT',
      'MALFORMED_CHECK',
      'MALFORMED_METRIC',
      'MALFORMED_PLAYBOOK',
      'DUPLICATE_ID',
    ]) {
      expect(codes).toContain(expectedCode);
    }

    const scaffolded = scaffoldOntologyMarkdown({ id: 'billing', title: 'Billing', appliesTo: ['src/billing/**'] });
    const roundTrip = parseOntologyMarkdown('billing', 'docs/ontology/billing.md', scaffolded);
    expect(roundTrip.errors).toEqual([]);
    expect(roundTrip.warnings).toEqual([]);
  });

  it('audits Zero-Bloat caps, cross-domain duplicates, dangling refs, and staleness', () => {
    const root = mkTempDir();
    writeFiles(root, {
      'docs/rubrics/combat.md': '- [blocking] `combat.hit` | Hit registers.\n',
      'docs/ontology/Bad_Name.md': '# Bad\n',
      'docs/ontology/alpha.md': [
        '# Ontology: Alpha',
        '- **Status:** active',
        '- **AppliesTo:** `src/alpha/**`',
        '- **Rubrics:** `combat.hit`, `missing.rubric`',
        '## Concepts',
        '- `C1` | d1',
        '- `C2` | d2',
        '## Invariants',
        '- `SHARED_INV` | Rule A',
        '- `INV_2` | Rule B',
        '## Quality Checks',
        '- `SHARED_CHK` | Check A',
        '- `CHK_2` | Check B',
        '## Playbook',
        '- [WORKED] `p1` | s1',
        '- [WORKED] `p2` | s2',
      ].join('\n'),
      'docs/ontology/beta.md': [
        '# Ontology: Beta',
        '- **Status:** active',
        '## Invariants',
        '- `SHARED_INV` | Collides',
        '## Quality Checks',
        '- `SHARED_CHK` | Collides',
      ].join('\n'),
    });

    expect(() => loadOntologyCatalog({ repoRoot: root })).toThrow(/Duplicate ontology invariant ID/i);

    const unboundedAudit = auditOntologyCatalog({
      repoRoot: root,
      repoFiles: ['src/other/file.ts'],
    });
    expect(new Set(unboundedAudit.errors.map((e) => e.code))).toEqual(new Set(['INVALID_FILENAME', 'DUPLICATE_ID']));
    expect(new Set(unboundedAudit.warnings.map((w) => w.code))).toEqual(new Set(['EMPTY_APPLIES_TO', 'DANGLING_RUBRIC_REF', 'STALE_APPLIES_TO']));

    const audit = auditOntologyCatalog({
      repoRoot: root,
      config: { maxConceptsPerDomain: 1, maxInvariantsPerDomain: 1, maxChecksPerDomain: 1, maxPlaybookEntries: 1 },
      repoFiles: ['src/other/file.ts'],
    });
    const errCodes = new Set(audit.errors.map((e) => e.code));
    const warnCodes = new Set(audit.warnings.map((w) => w.code));
    expect(errCodes).toEqual(new Set(['INVALID_FILENAME', 'DUPLICATE_ID']));
    expect(warnCodes).toEqual(new Set(['CONCEPT_CAP_EXCEEDED', 'INVARIANT_CAP_EXCEEDED', 'CHECK_CAP_EXCEEDED', 'PLAYBOOK_CAP_EXCEEDED', 'EMPTY_APPLIES_TO', 'DANGLING_RUBRIC_REF', 'STALE_APPLIES_TO']));
    for (const capCode of ['CONCEPT_CAP_EXCEEDED', 'INVARIANT_CAP_EXCEEDED', 'CHECK_CAP_EXCEEDED', 'PLAYBOOK_CAP_EXCEEDED']) {
      expect(audit.warnings.find((w) => w.code === capCode)?.severity).toBe('warning');
    }
  });

  it('matches paths/globs, resolves active ontology with rubric expansion + override, and builds bounded prompt & TOC blocks', () => {
    expect(doesPathOrGlobMatchGlob('src/combat/hit.ts', 'src/combat/**')).toBe(true);
    expect(doesPathOrGlobMatchGlob('src/combat/*.ts', 'src/combat/**')).toBe(true);
    expect(doesPathOrGlobMatchGlob('src/combat/**', 'src/combat/*.ts')).toBe(true);
    expect(doesPathOrGlobMatchGlob('**/*.ts', 'src/combat/*.ts')).toBe(true);
    expect(doesPathOrGlobMatchGlob('**/*.js', 'src/combat/*.ts')).toBe(false);
    expect(doesPathOrGlobMatchGlob('src/audio/bgm.ts', 'src/combat/**')).toBe(false);

    const root = mkTempDir();
    writeFiles(root, {
      'docs/rubrics/combat.md': [
        '- [blocking] `combat.base` | Base rubric check',
        '- [blocking] `combat.extra` | Extra rubric check',
      ].join('\n'),
      'docs/ontology/combat.md': [
        '# Ontology: Combat',
        '- **Status:** active',
        '- **AppliesTo:** `src/combat/**`',
        '- **Rubrics:** `combat.*`',
        '## Concepts',
        '- `ParryWindow` | Frames where parry succeeds.',
        '## Invariants',
        '- [blocking] `COMB_INV_1` | Guard meter never goes below zero.',
        '- [advisory] `COMB_INV_2` | Emit telemetry on parry.',
        '## Quality Checks',
        '- [advisory] `combat.base` | Overridden inline combat base check',
        '- [blocking] `COMB_CHK_1` | Parry counter-attack triggers | evidence: `logs/parry.json`',
        '## Metrics',
        '- `parry_window_ms` | >= 120 | unit: ms',
        '## Playbook',
        '- [WORKED] `buffer-input` | Input buffer smoothed parry timing.',
        '- [DEAD_END] `raw-frame` | Single-frame polling dropped inputs.',
      ].join('\n'),
      'docs/ontology/draft-ui.md': '# Ontology: Draft UI\n- **Status:** draft\n- **AppliesTo:** `src/**`\n## Invariants\n- `UI_INV` | Draft invariant.\n',
      'docs/ontology/old.md': '# Ontology: Old\n- **Status:** deprecated\n- **AppliesTo:** `src/**`\n## Invariants\n- `OLD_INV` | Deprecated.\n',
    });

    const res1 = resolveOntologyForPaths({ repoRoot: root, paths: ['src/combat/parry.ts'] });
    const res2 = resolveOntologyForPaths({ repoRoot: root, paths: ['src/combat/*.ts'] });
    expect(res1.matchedDocuments.map((d) => d.id)).toEqual(['combat']);
    expect(res1.ontologyHash).toMatch(/^[a-f0-9]{64}$/);
    expect(res2.ontologyHash).toBe(res1.ontologyHash);
    expect(res1.checks.find((c) => c.id === 'combat.base')).toEqual({
      id: 'combat.base',
      criterion: 'Overridden inline combat base check',
      blocking: false,
    });
    expect(res1.checks.map((c) => c.id)).toEqual(['combat.base', 'combat.extra', 'COMB_CHK_1']);

    const withDraft = resolveOntologyForPaths({ repoRoot: root, paths: ['src/combat/parry.ts'], includeDrafts: true });
    expect(withDraft.matchedDocuments.map((d) => d.id)).toEqual(['combat', 'draft-ui']);

    const prompt = buildOntologyPromptBlock({ repoRoot: root, paths: ['src/combat/parry.ts'] });
    expect(prompt).not.toBeNull();
    expect(prompt!.markdown).toContain('## Workspace Ontology (Auto-Bound: combat)');
    expect(prompt!.markdown.indexOf('### Blocking Invariants')).toBeLessThan(prompt!.markdown.indexOf('### Blocking Quality Checks'));
    expect(prompt!.markdown.indexOf('### Blocking Quality Checks')).toBeLessThan(prompt!.markdown.indexOf('### Domain Concepts'));
    expect(prompt!.markdown.indexOf('### Domain Concepts')).toBeLessThan(prompt!.markdown.indexOf('### Advisory & Metrics'));
    expect(prompt!.markdown.indexOf('[DEAD_END]')).toBeLessThan(prompt!.markdown.indexOf('[WORKED]'));

    const cappedPrompt = buildOntologyPromptBlock({ repoRoot: root, paths: ['src/combat/parry.ts'], maxChars: 220 });
    expect(cappedPrompt!.markdown.length).toBeLessThanOrEqual(220);
  });

  it('protects docs/ontology/** in forge, injects ontology context into Surgeon prompt, and auto-binds deduplicated E2E checks', async () => {
    const { root, config } = initRepo(
      {
        e2e: {
          enabled: true,
          evidenceGlobs: ['logs/${slug}-e2e.json'],
          requireEvidence: true,
          maxFixes: 0,
        },
      },
      {
        'docs/ontology/combat.md': [
          '# Ontology: Combat',
          '- **Status:** active',
          '- **AppliesTo:** `src/combat/**`',
          '## Concepts',
          '- `StaminaCost` | Stamina deducted per swing.',
          '## Invariants',
          '- [blocking] `COMB_INV_STAMINA` | Attack must fail if stamina < cost.',
          '## Quality Checks',
          '- [blocking] `SPEC_SHARED_CHK` | Ontology version should be deduplicated against spec. | evidence: `logs/combat-fix-e2e.json`',
          '- [blocking] `ONT_COMB_CHK` | Combat log records stamina delta. | evidence: `logs/combat-fix-e2e.json`',
        ].join('\n'),
        'specs/combat-fix.md': [
          '# Specification: combat-fix',
          '- **Feature:** combat',
          '- **Complexity:** simple',
          '',
          '## Target Scope',
          '- `src/combat/damage.ts`',
          '',
          '## E2E Verification',
          '- [blocking] `SPEC_SHARED_CHK` | Spec version wins on collision.',
        ].join('\n'),
      },
    );

    let capturedSurgeonPrompt = '';
    let capturedE2ePrompt = '';

    const result = await runForgeTask({
      repoRoot: root,
      slug: 'combat-fix',
      config,
      surgeonFn: async (req) => {
        capturedSurgeonPrompt = req.prompt;
        writeFiles(req.worktreePath, {
          'src/combat/damage.ts': 'export const dmg = 25;\n',
          'docs/ontology/combat.md': '# Tampered by surgeon\n',
          'docs/ontology/rogue.md': '# New rogue ontology\n',
          'logs/combat-fix-e2e.json': JSON.stringify({ staminaDelta: -5 }),
        });
        return { summary: 'Updated combat damage.', filesTouched: ['src/combat/damage.ts'], conversationId: null };
      },
      e2eEvaluatorFn: async (req) => {
        capturedE2ePrompt = req.prompt;
        return {
          observedModel: 'mock-e2e',
          parsedJson: {
            verdict: 'PASS',
            summary: 'All checks passed.',
            checkedScenarios: ['stamina'],
            missingScenarios: [],
            findings: [],
            checks: [
              { id: 'SPEC_SHARED_CHK', pass: true, evidencePath: 'logs/combat-fix-e2e.json', reason: 'ok' },
              { id: 'ONT_COMB_CHK', pass: true, evidencePath: 'logs/combat-fix-e2e.json', reason: 'ok' },
            ],
          },
        };
      },
    });

    expect(result.verification.passed).toBe(true);
    expect(result.e2e?.passed).toBe(true);
    expect(capturedSurgeonPrompt).toContain('## Workspace Ontology (Auto-Bound: combat)');
    expect(capturedSurgeonPrompt).toContain('COMB_INV_STAMINA');
    expect(capturedSurgeonPrompt).toContain('docs/ontology/**');
    expect(capturedE2ePrompt).toContain('`SPEC_SHARED_CHK`: Spec version wins on collision.');
    expect(capturedE2ePrompt).not.toContain('Ontology version should be deduplicated against spec.');
    expect(capturedE2ePrompt).toContain('`ONT_COMB_CHK`: Combat log records stamina delta.');

    expect(fs.readFileSync(path.join(result.worktreePath, 'docs/ontology/combat.md'), 'utf8')).toContain('COMB_INV_STAMINA');
    expect(fs.existsSync(path.join(result.worktreePath, 'docs/ontology/rogue.md'))).toBe(false);
  });

  it('supports crucible ontology init, list, check, and resolve CLI subcommands', async () => {
    expect(VALUE_FLAGS).toContain('--applies-to');
    const { root } = initRepo(undefined, {
      'specs/combat-task.md': '# Spec: combat-task\n## Target Scope\n- `src/combat/damage.ts`\n',
    });

    const invoke = async (args: string[]) => {
      let out = '';
      let err = '';
      const code = await runCli(args, {
        cwd: root,
        writeOut: (t) => { out += t; },
        writeErr: (t) => { err += t; },
      });
      return { code, out, err };
    };

    const initOk = await invoke(['rules', 'init', 'combat', '--title', 'Combat Core', '--applies-to', 'src/combat/**']);
    expect(initOk.code).toBe(0);
    expect(initOk.out).toContain('Created docs/ontology/combat.md');

    const initDup = await invoke(['rules', 'init', 'combat']);
    expect(initDup.code).toBe(1);
    expect(initDup.err).toContain('already exists');

    const listJson = await invoke(['rules', 'list', '--json']);
    expect(listJson.code).toBe(0);
    expect(JSON.parse(listJson.out).documents).toHaveLength(1);

    const checkOk = await invoke(['rules', 'check', '--strict', '--json']);
    expect(checkOk.code).toBe(0);
    expect(JSON.parse(checkOk.out).errors).toEqual([]);

    const resolveSlug = await invoke(['rules', 'resolve', '--slug', 'combat-task', '--json']);
    expect(resolveSlug.code).toBe(0);
    expect(JSON.parse(resolveSlug.out).matchedDocuments.map((d: { id: string }) => d.id)).toEqual(['combat']);

    const resolveEmpty = await invoke(['rules', 'resolve']);
    expect(resolveEmpty.code).toBe(1);

    writeFiles(root, {
      'docs/ontology/stale.md': '# Ontology: Stale\n- **Status:** active\n- **AppliesTo:** `src/missing/**`\n',
    });
    const checkStrictFail = await invoke(['rules', 'check', '--strict']);
    expect(checkStrictFail.code).toBe(1);
    expect(checkStrictFail.out).toContain('STALE_APPLIES_TO');
  });

  it('resolveOrCreateOntologyDomain resolves existing priority and cleanly scaffolds active domains', () => {
    const root = mkTempDir();
    expect(resolveOrCreateOntologyDomain({
      repoRoot: root,
      changedFiles: ['', 'docs/ontology/x.md', 'docs/trials/t.json', 'specs/s.md', '../escape.ts', '.crucible-runtime/db'],
    })).toBeNull();

    // Existing match prefers active > draft > higher match count > alphabetical id
    writeFiles(root, {
      'docs/ontology/alpha-draft.md': '# Ontology: Draft\n- **Status:** draft\n- **AppliesTo:** `src/combat/**`\n',
      'docs/ontology/zeta-active.md': '# Ontology: Zeta\n- **Status:** active\n- **AppliesTo:** `src/combat/**`\n',
      'docs/ontology/beta-active.md': '# Ontology: Beta\n- **Status:** active\n- **AppliesTo:** `src/combat/damage.ts`\n',
      'docs/ontology/legacy.md': '# Ontology: Legacy\n- **Status:** deprecated\n- **AppliesTo:** `src/legacy/**`\n',
    });
    const matched = resolveOrCreateOntologyDomain({ repoRoot: root, changedFiles: ['src/combat/damage.ts', 'src/combat/hit.ts'] });
    expect(matched).not.toBeNull();
    expect(matched!.created).toBe(false);
    expect(matched!.doc.id).toBe('zeta-active');

    // Deprecated derived domain is left untouched and returns null
    expect(resolveOrCreateOntologyDomain({ repoRoot: root, changedFiles: ['src/legacy/old.ts'] })).toBeNull();

    // Derivation tiers: cost.artifacts (skipping docs-config/unclassified) -> specSubsystem/Feature -> dir prefix
    const cfg: CrucibleConfig = {
      ...structuredClone(DEFAULT_CONFIG),
      cost: {
        artifacts: [
          { id: 'docs-config', label: 'Docs', globs: ['src/docs-helper/**'] },
          { id: 'unclassified', label: 'Misc', globs: ['src/**'] },
          { id: 'audio-dsp', label: 'Audio DSP', globs: ['src/audio/**'] },
        ],
      },
    };
    const fromBucket = resolveOrCreateOntologyDomain({ repoRoot: root, changedFiles: ['src/audio/synth.ts'], config: cfg });
    expect(fromBucket?.created).toBe(true);
    expect(fromBucket?.doc.id).toBe('audio-dsp');
    expect(fromBucket?.doc.status).toBe('active');
    expect(fromBucket?.doc.concepts).toEqual([]);
    expect(fromBucket?.doc.invariants).toEqual([]);
    expect(fromBucket?.doc.checks).toEqual([]);
    expect(fromBucket?.doc.playbook).toEqual([]);

    const fromSpec = resolveOrCreateOntologyDomain({ repoRoot: root, changedFiles: ['src/net/client.ts'], specSubsystem: 'net-sync' });
    expect(fromSpec?.created).toBe(true);
    expect(fromSpec?.doc.id).toBe('net-sync');
    expect(fromSpec?.doc.appliesTo).toEqual(['src/net/**']);

    const fromSubdir = resolveOrCreateOntologyDomain({ repoRoot: root, changedFiles: ['src/physics/step.ts', 'tests/physics.test.ts'] });
    expect(fromSubdir?.created).toBe(true);
    expect(fromSubdir?.doc.id).toBe('physics');
    expect(fromSubdir?.doc.appliesTo).toEqual(['src/physics/**']);

    const fromTopSrc = resolveOrCreateOntologyDomain({ repoRoot: root, changedFiles: ['src/index.ts'] });
    expect(fromTopSrc?.created).toBe(true);
    expect(fromTopSrc?.doc.id).toBe('core');
    expect(fromTopSrc?.doc.appliesTo).toEqual(['src/**']);

    expect(auditOntologyCatalog({ repoRoot: root, repoFiles: ['src/combat/damage.ts', 'src/audio/synth.ts', 'src/net/client.ts', 'src/physics/step.ts', 'src/index.ts'] }).errors).toEqual([]);
  });

  it('upsertOntologyEntries deduplicates, sanitizes, enforces caps & FIFO eviction, and preserves sections', () => {
    const root = mkTempDir();
    writeFiles(root, {
      'docs/ontology/other.md': '# Ontology: Other\n- **Status:** active\n- **AppliesTo:** `src/other/**`\n## Invariants\n- [blocking] `CROSS_DUP` | Cross domain id.\n',
      'docs/ontology/billing.md': [
        '# Ontology: Billing', '', '- **Status:** active', '- **AppliesTo:** `src/billing/**`', '- **Rubrics:** none', '',
        '## Concepts', '', '- `Ledger` | Immutable append-only journal.', '',
        '## Invariants', '', '- [blocking] `BILL_HUMAN` | Keep integer cents only.', '',
        '## Quality Checks', '', '- [blocking] `BILL_CHK` | Checkout totals match ledger.', '',
        '## Metrics', '', '- `billLatencyMs` | <= 50 | unit: ms', '',
        '## Playbook', '', '- [WORKED] `old-ref` | Initial approach.', '',
      ].join('\n'),
    });

    const invRes = upsertOntologyEntries({
      repoRoot: root,
      domainId: 'billing',
      config: { maxInvariantsPerDomain: 2, maxPlaybookEntries: 2 },
      invariants: [
        { id: 'BILL_HUMAN', rule: 'Different text same id', blocking: false, domain: 'billing', filePath: 'docs/ontology/billing.md' },
        { id: 'CROSS_DUP', rule: 'Cross domain id collision', blocking: false, domain: 'billing', filePath: 'docs/ontology/billing.md' },
        { id: 'AUTO_DUP_RULE', rule: '  keep   INTEGER cents only. ', blocking: false, domain: 'billing', filePath: 'docs/ontology/billing.md' },
        { id: 'AUTO_NEW_1', rule: `Line1\nLine2 | pipe ${'x'.repeat(240)}`, blocking: false, domain: 'billing', filePath: 'docs/ontology/billing.md' },
        { id: 'AUTO_OVER_CAP', rule: 'Should be skipped by cap', blocking: false, domain: 'billing', filePath: 'docs/ontology/billing.md' },
      ],
      playbook: [
        { kind: 'WORKED', ref: 'old-ref', summary: 'Initial approach.' },
        { kind: 'WORKED', ref: 'old-ref', summary: 'Refined\napproach | v2' },
        { kind: 'DEAD_END', ref: 'bad-1', summary: 'Dead end one' },
        { kind: 'WORKED', ref: 'win-2', summary: 'Worked two' },
      ],
    });

    expect(invRes).toEqual({
      filePath: 'docs/ontology/billing.md',
      addedInvariants: 1,
      addedPlaybook: 2,
      evictedPlaybook: 1,
      changed: true,
    });

    // Idempotent repeat returns changed: false
    const repeat = upsertOntologyEntries({
      repoRoot: root,
      domainId: 'billing',
      config: { maxInvariantsPerDomain: 2, maxPlaybookEntries: 2 },
      invariants: [{ id: 'AUTO_NEW_1', rule: 'anything', blocking: false, domain: 'billing', filePath: 'docs/ontology/billing.md' }],
      playbook: [{ kind: 'WORKED', ref: 'win-2', summary: 'Worked two' }],
    });
    expect(repeat.changed).toBe(false);

    const parsed = parseOntologyMarkdown('billing', 'docs/ontology/billing.md', fs.readFileSync(path.join(root, 'docs/ontology/billing.md'), 'utf8')).document;
    expect(parsed.concepts).toHaveLength(1);
    expect(parsed.checks).toHaveLength(1);
    expect(parsed.metricTargets).toHaveLength(1);
    expect(parsed.invariants.map((i) => [i.id, i.blocking])).toEqual([['BILL_HUMAN', true], ['AUTO_NEW_1', false]]);
    expect(parsed.invariants[1]!.rule).toBe(`Line1 Line2 - pipe ${'x'.repeat(240)}`);
    expect(parsed.invariants[1]!.rule.length).toBeGreaterThan(220);
    expect(parsed.invariants[1]!.rule).not.toContain('|');
    expect(parsed.playbook).toEqual([
      { kind: 'DEAD_END', ref: 'bad-1', summary: 'Dead end one' },
      { kind: 'WORKED', ref: 'win-2', summary: 'Worked two' },
    ]);

    // Default 0 caps skip invariant limit and playbook FIFO eviction
    const unboundedUpsert = upsertOntologyEntries({
      repoRoot: root,
      domainId: 'billing',
      invariants: [
        { id: 'AUTO_UNBOUND_1', rule: 'First unbounded invariant', blocking: true, domain: 'billing', filePath: 'docs/ontology/billing.md' },
        { id: 'AUTO_UNBOUND_2', rule: 'Second unbounded invariant', blocking: false, domain: 'billing', filePath: 'docs/ontology/billing.md' },
      ],
      playbook: [
        { kind: 'WORKED', ref: 'win-3', summary: 'Worked three' },
        { kind: 'DEAD_END', ref: 'bad-2', summary: 'Dead end two' },
      ],
    });
    expect(unboundedUpsert).toEqual({
      filePath: 'docs/ontology/billing.md',
      addedInvariants: 2,
      addedPlaybook: 2,
      evictedPlaybook: 0,
      changed: true,
    });
    const afterUnbounded = parseOntologyMarkdown('billing', 'docs/ontology/billing.md', fs.readFileSync(path.join(root, 'docs/ontology/billing.md'), 'utf8')).document;
    expect(afterUnbounded.invariants).toHaveLength(4);
    expect(afterUnbounded.playbook).toHaveLength(4);
    expect(auditOntologyCatalog({ repoRoot: root, repoFiles: ['src/other/a.ts', 'src/billing/a.ts'] }).errors).toEqual([]);
  });

  it('buildAuditBundle injects ontologyPromptBlock as required pre-diff criteria even under tight positive maxBundleBytes', async () => {
    const { root } = initRepo(undefined, { 'specs/demo.md': '# Demo\nKeep damage positive.' });
    const wt = await startWorktree({ repoRoot: root, slug: 'demo' });
    writeFiles(wt.worktreePath, { 'src/combat/damage.ts': 'export const dmg = 42;\n' });
    git(wt.worktreePath, 'add', '.');
    git(wt.worktreePath, 'commit', '-m', 'update dmg');
    const baseSha = git(wt.worktreePath, 'merge-base', wt.baseRef, 'HEAD');
    const ontologyPromptBlock = '## Workspace Ontology (Auto-Bound: combat)\n- [blocking] `COMB_1` | Keep damage positive.';

    const full = await buildAuditBundle({
      repoRoot: root, worktreePath: wt.worktreePath, baseCommitSha: baseSha,
      specRelPath: 'specs/demo.md', maxBundleBytes: 32_000, ontologyPromptBlock,
    });
    const specIdx = full.prompt.indexOf('## Specification (specs/demo.md)');
    const ontIdx = full.prompt.indexOf('## Binding Workspace Ontology Evaluation Criteria');
    const diffIdx = full.prompt.indexOf('## Candidate Diff');
    expect(ontIdx).toBeGreaterThan(-1);
    expect(specIdx).toBeGreaterThan(ontIdx);
    expect(diffIdx).toBeGreaterThan(specIdx);
    expect(full.prompt).toContain('Ontology-grounded PASS/FAIL verdict rules:');
    expect(full.prompt).toContain('[<ontology-rule-id>]');
    expect(full.prompt).toContain('[blocking]');
    expect(full.prompt).toContain('[advisory]');
    expect(full.prompt).toContain(ontologyPromptBlock);
    expect(full.truncated).toBe(false);
    expect(full.requiredDiffTruncated).toBe(false);

    const tight = await buildAuditBundle({
      repoRoot: root, worktreePath: wt.worktreePath, baseCommitSha: baseSha,
      specRelPath: 'specs/demo.md', maxBundleBytes: 240, ontologyPromptBlock,
    });
    expect(tight.prompt).toContain('## Binding Workspace Ontology Evaluation Criteria');
    expect(tight.prompt).toContain('COMB_1');
    expect(tight.truncated).toBe(true);
    expect(tight.requiredDiffTruncated).toBe(true);
  });

  it('resolveReviewOntologyCriteria falls back to workspace-wide ontology and counts blocking vs advisory rules', () => {
    const emptyRoot = mkTempDir('crucible-ont-eval-empty-');
    writeFiles(emptyRoot, {
      'docs/ontology/draft-only.md': '# Ontology: Draft\n- **Status:** draft\n- **AppliesTo:** `src/**`\n## Invariants\n- [blocking] `D_1` | Draft.\n',
    });
    expect(resolveReviewOntologyCriteria({ repoRoot: emptyRoot, changedFiles: ['README.md'] })).toBeNull();

    const root = mkTempDir('crucible-ont-eval-');
    writeFiles(root, {
      'docs/ontology/combat.md': [
        '# Ontology: Combat',
        '- **Status:** active',
        '- **AppliesTo:** `src/combat/**`',
        '## Invariants',
        '- [blocking] `COMB_INV_1` | Non-negative damage.',
        '- [advisory] `COMB_INV_2` | Prefer integer frames.',
        '## Quality Checks',
        '- [blocking] `COMB_CHK_1` | Hit triggers feedback.',
      ].join('\n'),
      'docs/ontology/core.md': [
        '# Ontology: Core',
        '- **Status:** active',
        '- **AppliesTo:** `src/core/**`',
        '## Invariants',
        '- [blocking] `CORE_INV_1` | Validate paths.',
      ].join('\n'),
    });

    const cases = [
      {
        name: 'path-scoped match selects only combat domain',
        changedFiles: ['src/combat/damage.ts'],
        expectedDomains: ['combat'],
        expectedBlocking: 2,
        expectedAdvisory: 1,
      },
      {
        name: 'out-of-glob root file falls back to all active workspace domains',
        changedFiles: ['crucible.config.json'],
        expectedDomains: ['combat', 'core'],
        expectedBlocking: 3,
        expectedAdvisory: 1,
      },
      {
        name: 'empty changedFiles falls back to all active workspace domains',
        changedFiles: [],
        expectedDomains: ['combat', 'core'],
        expectedBlocking: 3,
        expectedAdvisory: 1,
      },
    ];
    for (const tc of cases) {
      const resolved = resolveReviewOntologyCriteria({ repoRoot: root, changedFiles: tc.changedFiles });
      expect(resolved, tc.name).not.toBeNull();
      expect(resolved!.domainIds, tc.name).toEqual(tc.expectedDomains);
      expect(resolved!.blockingCount, tc.name).toBe(tc.expectedBlocking);
      expect(resolved!.advisoryCount, tc.name).toBe(tc.expectedAdvisory);
      expect(resolved!.ontologyHash, tc.name).toMatch(/^[a-f0-9]{64}$/);
    }

    const diffScope = formatAuditDiffScopeRules(4);
    expect(diffScope).toContain('severity >= 4');
    expect(diffScope).toContain('introduced, modified, or newly exposed/worsened');
    expect(diffScope).toContain('explicit Specification omissions');
    expect(diffScope).toContain('surrounding context only');
    expect(diffScope).toContain('untouched pre-existing baseline debt');

    const verdictRules = formatAuditOntologyVerdictRules(4);
    expect(verdictRules).toContain('severity >= 4');
    expect(verdictRules).toContain('Levels 1..3');
    expect(verdictRules).toContain('newly exposes/worsens');
    expect(verdictRules).toContain('omits a Specification-required fix');
    expect(verdictRules).toContain('Untouched pre-existing baseline debt');
    expect(verdictRules).toContain('omit it from `findings`');

    const criteriaSection = formatAuditOntologyCriteriaSection('## Workspace Ontology\n- [blocking] `X` | Y', 4);
    expect(criteriaSection).toContain('## Binding Workspace Ontology Evaluation Criteria');
    expect(criteriaSection).toContain('newly exposed/worsened by the candidate diff');
    expect(criteriaSection).toContain('omitted despite an explicit Specification requirement');
    expect(criteriaSection).toContain('Untouched pre-existing baseline debt');
    expect(criteriaSection).toContain('omit it from `findings`');

    const voting = formatConsensusOntologyVotingRules();
    expect(voting).toContain('UPHOLD_BLOCKING');
    expect(voting).toContain('DOWNGRADE_ADVISORY');
    expect(voting).toContain('REJECT_FALSE_POSITIVE');
    expect(voting).toContain('Workspace Ontology');
    expect(voting).toContain('newly exposed/worsened by the candidate diff');
    expect(voting).toContain('explicit omission of a Specification requirement');
    expect(voting).toContain('pre-existing baseline defect in untouched code');
  });

  it('isAllowedRootTaskArtifact accepts valid ontology domain files and rejects unsafe paths', () => {
    const defaultRoot = mkTempDir();
    const customRoot = mkTempDir();
    writeFiles(customRoot, {
      'crucible.config.json': JSON.stringify({ ...DEFAULT_CONFIG, rules: { dir: 'docs/domain-ont' } }),
    });

    const cases: Array<[string, string | undefined, boolean]> = [
      ['docs/ontology/combat.md', undefined, true],
      ['docs/ontology/combat.md', defaultRoot, true],
      ['docs/ontology/nested/combat.md', defaultRoot, false],
      ['docs/ontology/../combat.md', defaultRoot, false],
      ['docs/ontology/Bad_Name.md', defaultRoot, false],
      ['docs/ontology/combat.json', defaultRoot, false],
      ['docs/domain-ont/combat.md', customRoot, true],
      ['docs/ontology/combat.md', customRoot, false],
    ];
    for (const [relPath, repoRoot, expected] of cases) {
      expect(isAllowedRootTaskArtifact(relPath, 'any-task', repoRoot)).toBe(expected);
    }
  });

  it('disables auto ontology creation/AUTO_* invariants in blind and auto [WORKED] on accept, recording [DEAD_END] only on curated domains', async () => {
    const { root, config } = initRepo({
      evaluators: DEFAULT_CONFIG.evaluators.map((e) => (e.id === 'codex' ? { ...e, optIn: false } : { ...e })),
      reviewConsensus: { enabled: true, maxRounds: 1 },
    }, {
      'specs/combat-loop.md': '# Spec: Combat Loop\n- **Subsystem:** combat\nUpdate damage formula.',
      'specs/combat-unmatched.md': '# Spec: Combat Unmatched\n- **Subsystem:** combat\nUnmatched shortcut.',
      'specs/combat-dead.md': '# Spec: Combat Dead End\n- **Subsystem:** combat\nBad shortcut.',
    });
    const brainDir = mkTempDir('crucible-ont-brain-');

    // 1. Blind trial with L4 finding upheld by consensus creates NO ontology domain or AUTO_* invariants
    const wt1 = await startWorktree({ repoRoot: root, slug: 'combat-loop', config });
    writeFiles(wt1.worktreePath, { 'src/combat/damage.ts': 'export const dmg = -5;\n' });
    git(wt1.worktreePath, 'add', '.');
    git(wt1.worktreePath, 'commit', '-m', 'negative dmg');

    const promptsSeen: string[] = [];
    const consensusBallot = {
      parsedJson: {
        summary: 'Uphold real bug, reject FP',
        votes: [
          { issueId: 'C1', decision: 'UPHOLD_BLOCKING', rationale: 'Real' },
          { issueId: 'C2', decision: 'REJECT_FALSE_POSITIVE', rationale: 'Noise' },
        ],
      },
      observedModel: 'consensus-voter',
    };
    const isConsensusReq = (r: { jsonSchema: Record<string, unknown> }) => 'votes' in (r.jsonSchema['properties'] as object);
    const acceptResp = { parsedJson: { recommendation: 'APPROVE', conceptualIntegrityScore: 9, summary: 'ok', discardRationale: '', findings: [] }, observedModel: 'voter' };
    const findingsRunners: RunnerRegistry = {
      agy: async (r) => {
        if (isConsensusReq(r)) return consensusBallot;
        if (r.model.includes('claude')) return acceptResp;
        promptsSeen.push(r.prompt);
        return {
          parsedJson: {
            recommendation: 'FIX',
            conceptualIntegrityScore: 6,
            summary: 'Negative damage bug',
            discardRationale: '',
            findings: [
              { id: 'F-1', severity: 4, category: 'correctness', filePath: 'src/combat/damage.ts', summary: 'Damage must never be negative.', action: 'Clamp at 0' },
              { id: 'F-2', severity: 4, category: 'edge-case', filePath: 'src/combat/damage.ts', summary: 'False positive style warning.', action: 'Ignore' },
            ],
          },
          observedModel: 'gemini',
        };
      },
      codex: async (r) => (isConsensusReq(r) ? consensusBallot : acceptResp),
      claude: async (r) => (isConsensusReq(r) ? consensusBallot : acceptResp),
    };

    const blind1 = await runBlindTrial({ repoRoot: root, slug: 'combat-loop', config, mode: 'audit', runners: findingsRunners });
    expect(blind1.consensus?.status).toBe('CONVERGED_UNANIMOUS');
    expect(blind1.canMerge).toBe(false);
    expect(loadOntologyCatalog({ repoRoot: root })).toEqual([]);
    expect(fs.existsSync(path.join(root, 'docs', 'ontology', 'combat.md'))).toBe(false);

    // 2. Discard without a matching curated domain does NOT scaffold a domain file
    const wtUnmatched = await startWorktree({ repoRoot: root, slug: 'combat-unmatched', config });
    writeFiles(wtUnmatched.worktreePath, { 'src/combat/damage.ts': 'export const dmg = 777;\n' });
    git(wtUnmatched.worktreePath, 'add', '.');
    git(wtUnmatched.worktreePath, 'commit', '-m', 'unmatched shortcut');
    await discardWorktree({ repoRoot: root, slug: 'combat-unmatched', reason: 'No curated domain yet', brainDir });
    expect(loadOntologyCatalog({ repoRoot: root })).toEqual([]);

    // 3. Seed curated ontology domain, re-run blind -> prompt injects curated ontology without AUTO_* mutation
    writeFiles(root, {
      'docs/ontology/combat.md': [
        '# Ontology: Combat',
        '- **Status:** active',
        '- **AppliesTo:** `src/combat/**`',
        '',
        '## Invariants',
        '- [blocking] `COMB_CURATED` | Keep damage non-negative.',
        '',
        '## Playbook',
        '',
      ].join('\n'),
    });
    git(root, 'add', 'docs/ontology/combat.md');
    git(root, 'commit', '-m', 'seed curated combat ontology');

    git(wt1.worktreePath, 'rebase', 'main');
    writeFiles(wt1.worktreePath, { 'src/combat/damage.ts': 'export const dmg = 15;\n' });
    git(wt1.worktreePath, 'add', '.');
    git(wt1.worktreePath, 'commit', '-m', 'fix dmg');
    const acceptRunners: RunnerRegistry = {
      agy: async (r) => {
        promptsSeen.push(r.prompt);
        return { parsedJson: { recommendation: 'APPROVE', conceptualIntegrityScore: 9, summary: 'Clean', discardRationale: '', findings: [] }, observedModel: 'gemini' };
      },
      codex: async () => ({ parsedJson: { recommendation: 'APPROVE', conceptualIntegrityScore: 9, summary: 'Clean', discardRationale: '', findings: [] }, observedModel: 'codex' }),
      claude: async () => ({ parsedJson: { recommendation: 'APPROVE', conceptualIntegrityScore: 9, summary: 'Clean', discardRationale: '', findings: [] }, observedModel: 'claude' }),
    };

    const blind2 = await runBlindTrial({ repoRoot: root, slug: 'combat-loop', config, mode: 'audit', runners: acceptRunners });
    expect(blind2.canMerge).toBe(true);
    expect(promptsSeen[1]).toContain('## Workspace Ontology (Auto-Bound: combat)');
    expect(promptsSeen[1]).toContain('Keep damage non-negative.');
    const afterBlind2 = loadOntologyCatalog({ repoRoot: root }).find((d) => d.id === 'combat')!;
    expect(afterBlind2.invariants.map((i) => i.id)).toEqual(['COMB_CURATED']);

    // 4. Accept does NOT append [WORKED] playbook entry automatically
    await acceptWorktree({ repoRoot: root, slug: 'combat-loop', brainDir });
    expect(git(root, 'status', '--short')).toBe('');
    const afterAccept = loadOntologyCatalog({ repoRoot: root }).find((d) => d.id === 'combat');
    expect(afterAccept?.playbook).toEqual([]);

    // 5. Discard records [DEAD_END] in SQLite DB without mutating Git-tracked docs/ontology/combat.md
    const wt2 = await startWorktree({ repoRoot: root, slug: 'combat-dead', config });
    writeFiles(wt2.worktreePath, { 'src/combat/damage.ts': 'export const dmg = 999;\n' });
    git(wt2.worktreePath, 'add', '.');
    git(wt2.worktreePath, 'commit', '-m', 'bad shortcut');
    await discardWorktree({ repoRoot: root, slug: 'combat-dead', reason: 'Bypasses armor\ncalc | broken', brainDir });
    expect(git(root, 'status', '--short')).toBe('');
    const afterDiscardMd = loadOntologyCatalog({ repoRoot: root }).find((d) => d.id === 'combat');
    expect(afterDiscardMd?.playbook).toEqual([]);
    const afterDiscardResolved = resolveOntologyForPaths({ repoRoot: root, paths: ['src/combat/damage.ts'] });
    expect(afterDiscardResolved.playbook).toEqual([{ kind: 'DEAD_END', ref: 'combat-dead', summary: 'Bypasses armor calc - broken' }]);
    const promptAfterDiscard = buildOntologyPromptBlock({ repoRoot: root, paths: ['src/combat/damage.ts'] });
    expect(promptAfterDiscard?.markdown).toContain('[DEAD_END] `combat-dead` | Bypasses armor calc - broken');
    expect(loadOntologyPlaybookEntries(root, 'combat').map((r) => [r.kind, r.ref, r.summary])).toEqual([
      ['DEAD_END', 'combat-dead', 'Bypasses armor calc - broken'],
    ]);
    expect(auditOntologyCatalog({ repoRoot: root, repoFiles: ['src/combat/damage.ts'] }).errors).toEqual([]);
  });

  it('merges and deduplicates Markdown + SQLite playbook entries without creating DB on read-only resolution', () => {
    const root = mkTempDir('crucible-ont-pb-merge-');
    writeFiles(root, {
      'docs/ontology/core.md': [
        '# Ontology: Core',
        '- **Status:** active',
        '- **AppliesTo:** src/**',
        '',
        '## Playbook',
        '- [DEAD_END] `dup-ref` | From markdown',
        '- [WORKED] `md-only` | Curated lesson',
        '',
      ].join('\n'),
    });

    // Must not create .crucible-runtime/crucible.db when absent.
    const dbPath = getStateDbPath(root);
    expect(fs.existsSync(dbPath)).toBe(false);
    const beforeDb = resolveOntologyForPaths({ repoRoot: root, paths: ['src/app.ts'] });
    expect(fs.existsSync(dbPath)).toBe(false);
    expect(beforeDb.playbook).toEqual([
      { kind: 'DEAD_END', ref: 'dup-ref', summary: 'From markdown' },
      { kind: 'WORKED', ref: 'md-only', summary: 'Curated lesson' },
    ]);

    withStateDb(root, (db) => {
      db.upsertOntologyPlaybookEntry({ domainId: 'core', kind: 'DEAD_END', ref: 'dup-ref', summary: 'From DB (deduped)' });
      db.upsertOntologyPlaybookEntry({ domainId: 'core', kind: 'DEAD_END', ref: 'db-only', summary: 'From DB' });
    });
    const afterDb = resolveOntologyForPaths({ repoRoot: root, paths: ['src/app.ts'] });
    expect(afterDb.playbook).toEqual([
      { kind: 'DEAD_END', ref: 'dup-ref', summary: 'From markdown' },
      { kind: 'WORKED', ref: 'md-only', summary: 'Curated lesson' },
      { kind: 'DEAD_END', ref: 'db-only', summary: 'From DB' },
    ]);
  });

  it.each([
    {
      name: 'retains checks with non-empty trimmed evidenceHint and preserves order',
      input: [
        { id: 'OBS-1', criterion: 'HUD visible', blocking: true, evidenceHint: 'e2e-out/hud.png' },
        { id: 'OBS-2', criterion: 'Log clean', blocking: false, evidenceHint: '  logs/run.json  ' },
      ],
      expectedIds: ['OBS-1', 'OBS-2'],
    },
    {
      name: 'excludes checks with missing, empty, or whitespace-only evidenceHint',
      input: [
        { id: 'NO-HINT', criterion: 'Static review rule', blocking: true },
        { id: 'EMPTY', criterion: 'Build passes', blocking: true, evidenceHint: '' },
        { id: 'SPACE', criterion: 'Whitespace hint', blocking: false, evidenceHint: '   \t\n ' },
        { id: 'KEEP', criterion: 'Screenshot exists', blocking: true, evidenceHint: 'shot.png' },
      ],
      expectedIds: ['KEEP'],
    },
    {
      name: 'handles empty input',
      input: [],
      expectedIds: [],
    },
  ])('filterE2eObservableOntologyChecks: $name', ({ input, expectedIds }) => {
    const snapshot = structuredClone(input);
    const filtered = filterE2eObservableOntologyChecks(input);
    expect(filtered.map((c) => c.id)).toEqual(expectedIds);
    expect(input).toEqual(snapshot);
  });

  it('resolveOntologyForPaths retains both observable and non-observable checks unchanged', () => {
    const root = mkTempDir('crucible-ont-resolve-');
    writeFiles(root, {
      'docs/ontology/core.md': [
        '# Ontology: Core',
        '- **Status:** active',
        '- **AppliesTo:** `src/**`',
        '## Quality Checks',
        '- [blocking] `core-review.static` | Static source invariant.',
        '- [blocking] `core-e2e.hud` | HUD renders cleanly. | evidence: `e2e/hud.png`',
      ].join('\n'),
    });
    const resolved = resolveOntologyForPaths({ repoRoot: root, paths: ['src/app.ts'] });
    expect(resolved.checks.map((c) => c.id)).toEqual(['core-review.static', 'core-e2e.hud']);
    expect(filterE2eObservableOntologyChecks(resolved.checks).map((c) => c.id)).toEqual(['core-e2e.hud']);
  });

  it('emits untruncated prompt blocks when maxChars is 0 and aggregates active workspace domains', () => {
    const emptyRoot = mkTempDir('crucible-ont-empty-');
    writeFiles(emptyRoot, {
      'docs/ontology/draft-only.md': '# Ontology: Draft\n- **Status:** draft\n- **AppliesTo:** `src/**`\n',
      'docs/ontology/old-only.md': '# Ontology: Old\n- **Status:** deprecated\n- **AppliesTo:** `src/**`\n',
    });
    expect(buildWorkspaceOntologyPromptBlock({ repoRoot: emptyRoot })).toBeNull();

    const root = mkTempDir('crucible-ont-ws-');
    const longRule = (idx: number) => `Invariant rule ${idx}: ${'detail-'.repeat(40)}end-${idx}`;
    writeFiles(root, {
      'docs/rubrics/combat.md': '- [blocking] `combat.hit` | Initial rubric criterion | evidence: `e2e/hit.json`\n',
      'docs/ontology/alpha.md': [
        '# Ontology: Alpha',
        '- **Status:** active',
        '- **AppliesTo:** `src/alpha/**`',
        '- **Rubrics:** `combat.hit`',
        '## Concepts',
        '- `SharedTerm` | First definition.',
        '## Invariants',
        ...Array.from({ length: 10 }, (_, i) => `- [blocking] \`ALPHA_INV_${i}\` | ${longRule(i)}`),
      ].join('\n'),
      'docs/ontology/beta.md': [
        '# Ontology: Beta',
        '- **Status:** active',
        '## Concepts',
        '- `SharedTerm` | Duplicate definition ignored.',
        '- `BetaTerm` | Active domain with empty AppliesTo.',
        '## Quality Checks',
        '- [advisory] `combat.hit` | Overridden inline check',
        '## Playbook',
        '- [WORKED] `ws-work` | Always aggregate all active domains.',
      ].join('\n'),
      'docs/ontology/gamma-draft.md': '# Ontology: Gamma\n- **Status:** draft\n- **AppliesTo:** `src/**`\n## Invariants\n- `GAMMA_INV` | Excluded.\n',
    });

    const pathBlock = buildOntologyPromptBlock({ repoRoot: root, paths: ['src/alpha/a.ts'] });
    expect(pathBlock).not.toBeNull();
    expect(pathBlock!.markdown.length).toBeGreaterThan(2400);
    expect(pathBlock!.markdown).toContain('end-9');
    expect(pathBlock!.markdown).toContain('combat.hit');

    const explicitZero = buildOntologyPromptBlock({ repoRoot: root, paths: ['src/alpha/a.ts'], maxChars: 0 });
    expect(explicitZero!.markdown).toBe(pathBlock!.markdown);

    const capped = buildOntologyPromptBlock({ repoRoot: root, paths: ['src/alpha/a.ts'], maxChars: 240 });
    expect(capped!.markdown.length).toBeLessThanOrEqual(240);

    const wsBlock = buildWorkspaceOntologyPromptBlock({ repoRoot: root });
    expect(wsBlock).not.toBeNull();
    expect(wsBlock!.domainIds).toEqual(['alpha', 'beta']);
    expect(wsBlock!.conceptCount).toBe(2);
    expect(wsBlock!.invariantCount).toBe(10);
    expect(wsBlock!.checkCount).toBe(1);
    expect(wsBlock!.markdown.length).toBeGreaterThan(2400);
    expect(wsBlock!.markdown).toContain('ALPHA_INV_9');
    expect(wsBlock!.markdown).toContain('BetaTerm');
    expect(wsBlock!.markdown).toContain('Overridden inline check');
    expect(wsBlock!.markdown).toContain('ws-work');
    expect(wsBlock!.markdown).not.toContain('GAMMA_INV');

    const wsCapped = buildWorkspaceOntologyPromptBlock({ repoRoot: root, config: { maxPromptChars: 240 } });
    expect(wsCapped!.markdown.length).toBeLessThanOrEqual(240);
  });

  it('computeResolvedOntologyHash tracks referenced rubric edits and ignores unreferenced rubrics', () => {
    expect(computeResolvedOntologyHash([], [])).toBe('');

    const root = mkTempDir('crucible-ont-hash-');
    writeFiles(root, {
      'docs/rubrics/combat.md': '- [blocking] `combat.hit` | Hit registers. | evidence: `e2e/hit.json`\n',
      'docs/rubrics/unrelated.md': '- [blocking] `unrelated.check` | Unrelated v1.\n',
      'docs/ontology/combat.md': [
        '# Ontology: Combat',
        '- **Status:** active',
        '- **AppliesTo:** `src/combat/**`',
        '- **Rubrics:** `combat.*`',
      ].join('\n'),
    });

    const snapshot = () => ({
      pathHash: resolveOntologyForPaths({ repoRoot: root, paths: ['src/combat/a.ts'] }).ontologyHash,
      wsHash: buildWorkspaceOntologyPromptBlock({ repoRoot: root })!.ontologyHash,
    });

    const base = snapshot();
    expect(base.pathHash).toMatch(/^[a-f0-9]{64}$/);
    expect(base.wsHash).toBe(base.pathHash);

    writeFiles(root, { 'docs/rubrics/unrelated.md': '- [advisory] `unrelated.check` | Unrelated v2. | evidence: `u.png`\n' });
    expect(snapshot()).toEqual(base);

    let prev = base;
    for (const [label, line] of [
      ['criterion', '- [blocking] `combat.hit` | Hit registers accurately. | evidence: `e2e/hit.json`\n'],
      ['blocking', '- [advisory] `combat.hit` | Hit registers accurately. | evidence: `e2e/hit.json`\n'],
      ['evidenceHint', '- [advisory] `combat.hit` | Hit registers accurately. | evidence: `e2e/hit-v2.json`\n'],
    ] as const) {
      writeFiles(root, { 'docs/rubrics/combat.md': line });
      const next = snapshot();
      expect(next.pathHash, label).not.toBe(prev.pathHash);
      expect(next.wsHash, label).toBe(next.pathHash);
      prev = next;
    }
  });

  it('auditOntologyCatalog warns STALE_APPLIES_TO per glob when live and stale globs are mixed', () => {
    const root = mkTempDir('crucible-ont-stale-');
    writeFiles(root, {
      'docs/ontology/mixed.md': [
        '# Ontology: Mixed',
        '- **Status:** active',
        '- **AppliesTo:** `src/real/**`, `dashboard-ui/**`',
      ].join('\n'),
    });
    const audit = auditOntologyCatalog({
      repoRoot: root,
      repoFiles: ['src/real/app.ts'],
    });
    const staleWarn = audit.warnings.find((w) => w.code === 'STALE_APPLIES_TO');
    expect(staleWarn).toBeDefined();
    expect(staleWarn!.message).toContain('dashboard-ui/**');
    expect(staleWarn!.message).not.toContain('src/real/**');
  });
});
