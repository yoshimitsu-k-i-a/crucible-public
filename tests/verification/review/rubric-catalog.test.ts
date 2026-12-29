import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG, loadConfig } from '../../../src/config.js';
import { runE2eVerification } from '../../../src/verification/evidence/e2e-runner.js';
import { runForgeTask } from '../../../src/execution/forge/forge.js';
import {
  auditRubricCatalog,
  DEFAULT_MAX_CRITERION_CHARS,
  formatRubricAuditSummary,
  getRubricRelPath,
  loadRubricCatalog,
  parseSpecRubricRefs,
  resolveSpecE2eChecks,
  scaffoldRubricMarkdown,
} from '../../../src/verification/review/rubric-catalog.js';
import type { CrucibleConfig } from '../../../src/types.js';
import { runGit, startWorktree } from '../../../src/execution/worktree/worktree.js';

const tempDirs: string[] = [];

function mkTempDir(prefix: string): string {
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

async function createGitRepo(configOverride?: Partial<CrucibleConfig>, files?: Record<string, string>): Promise<{ repo: string; config: CrucibleConfig }> {
  const repo = mkTempDir('crucible-rubric-repo-');
  await runGit(repo, ['init', '-b', 'main']);
  await runGit(repo, ['config', 'user.name', 'Crucible Rubric Test']);
  await runGit(repo, ['config', 'user.email', 'rubric@crucible.local']);
  const config: CrucibleConfig = { ...structuredClone(DEFAULT_CONFIG), ...configOverride };
  writeFiles(repo, {
    'crucible.config.json': JSON.stringify(config, null, 2),
    '.gitignore': '.crucible-runtime/\n',
    'src/app.ts': 'export const ok = true;\n',
    ...files,
  });
  await runGit(repo, ['add', '.']);
  await runGit(repo, ['commit', '-m', 'init']);
  return { repo, config };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

describe('e2e.rubric config parsing', () => {
  it('parses valid rubric settings and rejects invalid paths or bounds', () => {
    const dir = mkTempDir('crucible-rubric-cfg-');
    writeFiles(dir, {
      'crucible.config.json': JSON.stringify({
        e2e: {
          command: 'node e2e.mjs',
          criteria: { dir: 'docs/custom-rubrics', maxChecksPerDomain: 12, maxChecksPerTask: 18, maxCriterionChars: 140, staleAfterSpecs: 6 },
        },
      }),
    });
    expect(loadConfig(dir).e2e?.criteria).toEqual({
      dir: 'docs/custom-rubrics',
      maxChecksPerDomain: 12,
      maxChecksPerTask: 18,
      maxCriterionChars: 140,
      staleAfterSpecs: 6,
    });

    const invalidRubrics: Array<[unknown, RegExp]> = [
      ['bad', /must be an object/],
      [{ dir: '../escape' }, /unsafe path segment/],
      [{ dir: '/abs/rubrics' }, /safe repo-relative path/],
      [{ dir: '.crucible-runtime/rubrics' }, /cannot target \.crucible-runtime/],
      [{ maxChecksPerDomain: 0 }, /integer >= 1/],
      [{ maxChecksPerTask: 1.5 }, /integer >= 1/],
      [{ maxCriterionChars: 19 }, /integer >= 20/],
      [{ staleAfterSpecs: 0 }, /integer >= 1/],
    ];
    for (const [criteria, pattern] of invalidRubrics) {
      writeFiles(dir, { 'crucible.config.json': JSON.stringify({ e2e: { command: 'ok', criteria } }) });
      expect(() => loadConfig(dir)).toThrow(pattern);
    }
  });
});

describe('loadRubricCatalog, parseSpecRubricRefs, and resolveSpecE2eChecks', () => {
  it('loads multiple sorted domain files, handles missing directory, and rejects duplicate IDs', () => {
    const dir = mkTempDir('crucible-rubric-load-');
    expect(loadRubricCatalog({ repoRoot: dir })).toEqual([]);

    writeFiles(dir, {
      'docs/rubrics/ui.md': [
        '# UI Rubrics',
        '- [blocking] `UI.HUD.NO_OVERLAP` | HUD elements never overlap | evidence: `e2e-out/hud.png`',
        '```md',
        '- [blocking] `UI.FENCED` | Ignored inside fence',
        '```',
      ].join('\n'),
      'docs/rubrics/audio.md': '- [advisory] `AUDIO.SYNC` | Audio cues stay within 50ms of animation',
    });

    const loaded = loadRubricCatalog({ repoRoot: dir });
    expect(loaded).toEqual([
      { id: 'AUDIO.SYNC', criterion: 'Audio cues stay within 50ms of animation', blocking: false, domain: 'audio', filePath: 'docs/rubrics/audio.md', line: 1 },
      { id: 'UI.HUD.NO_OVERLAP', criterion: 'HUD elements never overlap', blocking: true, evidenceHint: 'e2e-out/hud.png', domain: 'ui', filePath: 'docs/rubrics/ui.md', line: 2 },
    ]);

    writeFiles(dir, { 'docs/rubrics/dup.md': '- [blocking] `UI.HUD.NO_OVERLAP` | Duplicate check' });
    expect(() => loadRubricCatalog({ repoRoot: dir })).toThrow(/docs\/rubrics\/dup\.md.*docs\/rubrics\/ui\.md/);
  });

  it('parses Rubrics references from header and E2E sections while ignoring fences and none tokens', () => {
    const spec = [
      '# Spec',
      '- **Rubrics:** `UI.HUD.NO_OVERLAP`, none; `AUDIO.*`, -',
      '## Design',
      '- **Rubrics:** `OUTSIDE.IGNORED`',
      '## E2E Verification',
      '- Rubrics: `なし`, `PERF.FPS`; `UI.HUD.NO_OVERLAP`',
      '```md',
      '- **Rubrics:** `FENCED.IGNORED`',
      '```',
    ].join('\n');
    expect(parseSpecRubricRefs(spec)).toEqual(['UI.HUD.NO_OVERLAP', 'AUDIO.*', 'PERF.FPS']);
  });

  it('resolves exact IDs, prefix/domain wildcards, spec-inline overrides, dangling refs, and task caps', () => {
    const dir = mkTempDir('crucible-rubric-res-');
    writeFiles(dir, {
      'docs/rubrics/ui.md': [
        '- [blocking] `UI.HUD.NO_OVERLAP` | HUD never overlaps',
        '- [advisory] `UI.THEME.CONTRAST` | Text contrast >= 4.5:1',
      ].join('\n'),
      'docs/rubrics/gameplay.md': '- [blocking] `COMBAT.HIT` | Hitstop triggers on melee strike',
    });

    const spec = [
      '# Task',
      '- **Rubrics:** `UI.*`, `gameplay.*`',
      '## E2E Scenarios',
      '- [blocking] `UI.THEME.CONTRAST` | Tightened blocking contrast >= 7:1 | evidence: `e2e-out/shot.png`',
      '- [advisory] `TASK.LOCAL` | Local scenario passes',
    ].join('\n');

    expect(resolveSpecE2eChecks({ repoRoot: dir, specContent: spec })).toEqual([
      { id: 'UI.HUD.NO_OVERLAP', criterion: 'HUD never overlaps', blocking: true },
      { id: 'UI.THEME.CONTRAST', criterion: 'Tightened blocking contrast >= 7:1', blocking: true, evidenceHint: 'e2e-out/shot.png' },
      { id: 'COMBAT.HIT', criterion: 'Hitstop triggers on melee strike', blocking: true },
      { id: 'TASK.LOCAL', criterion: 'Local scenario passes', blocking: false },
    ]);

    expect(() => resolveSpecE2eChecks({ repoRoot: dir, specContent: '- **Rubrics:** `MISSING.ID`' })).toThrow(/Unresolved rubric reference/);
    expect(() => resolveSpecE2eChecks({ repoRoot: dir, specContent: '- **Rubrics:** `NONE_PREFIX.*`' })).toThrow(/Unresolved rubric reference/);
    expect(() => resolveSpecE2eChecks({
      repoRoot: dir,
      specContent: '- **Rubrics:** `UI.*`, `gameplay.*`',
      config: { maxChecksPerTask: 2 },
    })).toThrow(/exceeds maxChecksPerTask/);
  });
});

describe('auditRubricCatalog and crucible rubric check CLI', () => {
  it('detects structural errors, dangling refs, unused and stale rubrics', () => {
    const dir = mkTempDir('crucible-rubric-audit-');
    writeFiles(dir, {
      'docs/rubrics/ui.md': [
        '- [blocking] `UI.USED_RECENT` | Recent check',
        '- [blocking] `UI.STALE_OLD` | Old check used only before window',
        '- [blocking] `UI.UNUSED` | Never referenced anywhere',
        '- [blocking] `UI.LONG` | This criterion text deliberately exceeds the configured twenty-five character cap',
        '- [blocking] `BAD_SYNTAX` missing pipe separator',
      ].join('\n'),
      'docs/rubrics/overflow.md': [
        '- [blocking] `OV.1` | First',
        '- [blocking] `OV.2` | Second',
        '- [blocking] `UI.USED_RECENT` | Duplicate across files',
      ].join('\n'),
      'specs/old-task.md': '# Old\n- **Rubrics:** `UI.STALE_OLD`\n',
      'specs/recent-1.md': '# R1\n- **Rubrics:** `UI.USED_RECENT`, `OV.*`, `DANGLING.ID`\n',
      'specs/recent-2.md': '# R2\n- **Rubrics:** `UI.USED_RECENT`, `OV.*`\n',
    });

    const baseSec = Math.floor(Date.now() / 1000) - 100;
    fs.utimesSync(path.join(dir, 'specs/old-task.md'), baseSec, baseSec);
    fs.utimesSync(path.join(dir, 'specs/recent-1.md'), baseSec + 10, baseSec + 10);
    fs.utimesSync(path.join(dir, 'specs/recent-2.md'), baseSec + 20, baseSec + 20);

    const audit = auditRubricCatalog({
      repoRoot: dir,
      config: { maxChecksPerDomain: 2, maxChecksPerTask: 2, maxCriterionChars: 80, staleAfterSpecs: 2 },
    });

    expect(audit.domainCount).toBe(2);
    expect(audit.specsScanned).toBe(3);
    expect(audit.staleWindowSpecs).toBe(2);
    expect(audit.errors.map((e) => e.kind)).toEqual(
      expect.arrayContaining(['malformed-bullet', 'domain-cap', 'criterion-length', 'duplicate-id', 'dangling-ref', 'task-cap']),
    );
    expect(audit.warnings.map((w) => `${w.kind}:${w.id}`)).toEqual([
      'stale:UI.STALE_OLD',
      'unused:UI.UNUSED',
      'unused:UI.LONG',
    ]);
  });

  it('audits rubric catalog programmatically with expected warnings and errors', () => {
    const dir = mkTempDir('crucible-rubric-cli-');
    writeFiles(dir, {
      'docs/rubrics/ui.md': [
        '- [blocking] `UI.ACTIVE` | Active check',
        '- [advisory] `UI.UNUSED` | Unused check',
      ].join('\n'),
      'specs/task-a.md': '# A\n- **Rubrics:** `UI.ACTIVE`\n',
    });

    const runCheck = () => formatRubricAuditSummary(auditRubricCatalog({ repoRoot: dir, specsDir: 'specs', ontologyDir: 'docs/ontology' }));

    const warnOut = runCheck();
    expect(warnOut).toContain('1 domain(s), 2 check(s), 1 spec(s) scanned');
    expect(warnOut).toContain('[unused] Unused rubric "UI.UNUSED"');

    writeFiles(dir, { 'docs/rubrics/ui.md': '- [blocking] `UI.ACTIVE` | Active check\n' });
    const cleanOut = runCheck();
    expect(cleanOut).toContain('Errors: 0 | Pruning warnings: 0');

    writeFiles(dir, { 'specs/task-a.md': '# A\n- **Rubrics:** `UI.MISSING`\n' });
    const hardErr = runCheck();
    expect(hardErr).toContain('[dangling-ref]');
  });

  it('validates getRubricRelPath and generates zero-error templates via scaffoldRubricMarkdown', () => {
    expect(getRubricRelPath('docs/rubrics', 'review')).toBe('docs/rubrics/review.md');
    expect(getRubricRelPath('docs/custom-rubrics', 'api-v2')).toBe('docs/custom-rubrics/api-v2.md');
    for (const [dir, id] of [['../escape', 'review'], ['.crucible-runtime/rubrics', 'review'], ['docs/rubrics', 'BadSlug'], ['docs/rubrics', '../x']] as const) {
      expect(() => getRubricRelPath(dir, id)).toThrow();
    }

    const md = scaffoldRubricMarkdown({ id: 'review', title: 'Project\nReview\r\nContract' });
    expect(md).toContain('# Rubric: Project Review Contract');
    expect(md).toContain('- [blocking] `review.');
    expect(md).toContain('- [advisory] `review.');

    const dir = mkTempDir('crucible-rubric-scaffold-');
    writeFiles(dir, { 'docs/rubrics/review.md': md });
    const items = loadRubricCatalog({ repoRoot: dir });
    expect(items.length).toBeGreaterThanOrEqual(3);
    expect(items.every((i) => i.id.startsWith('review.') && i.criterion.length <= DEFAULT_MAX_CRITERION_CHARS)).toBe(true);
    expect(auditRubricCatalog({ repoRoot: dir }).errors).toEqual([]);
  });

  it('counts active ontology Rubrics references (header + frontmatter) and ignores draft/deprecated', () => {
    const dir = mkTempDir('crucible-rubric-ont-refs-');
    writeFiles(dir, {
      'docs/rubrics/core.md': [
        '- [blocking] `core.header` | Bound via header',
        '- [blocking] `core.fm` | Bound via frontmatter',
        '- [advisory] `core.draft_only` | Bound only by draft',
        '- [advisory] `core.unused` | Unbound check',
      ].join('\n'),
      'docs/ontology/active-header.md': '# Ontology: Header\n- **Status:** active\n- **Rubrics:** `core.header`\n',
      'docs/ontology/active-fm.md': '---\nstatus: active\nrubrics:\n  - core.fm\n---\n# Ontology: FM\n',
      'docs/ontology/draft-domain.md': '# Ontology: Draft\n- **Status:** draft\n- **Rubrics:** `core.draft_only`\n',
      'docs/ontology/deprecated-domain.md': '# Ontology: Old\n- **Status:** deprecated\n- **Rubrics:** `core.unused`\n',
      'docs/custom-ont/extra.md': '# Ontology: Custom\n- **Status:** active\n- **Rubrics:** `core.*`\n',
      'specs/s1.md': '# S1\nNo rubrics.\n',
      'specs/s2.md': '# S2\nNo rubrics.\n',
    });

    const defAudit = auditRubricCatalog({ repoRoot: dir, config: { staleAfterSpecs: 2 } });
    expect(defAudit.errors).toEqual([]);
    expect(defAudit.specsScanned).toBe(2);
    expect(defAudit.refCounts['core.header']).toEqual({ total: 1, recent: 1 });
    expect(defAudit.refCounts['core.fm']).toEqual({ total: 1, recent: 1 });
    expect(defAudit.warnings.map((w) => `${w.kind}:${w.id}`)).toEqual([
      'unused:core.draft_only',
      'unused:core.unused',
    ]);

    const customAudit = auditRubricCatalog({ repoRoot: dir, ontologyDir: 'docs/custom-ont', config: { staleAfterSpecs: 2 } });
    expect(customAudit.warnings).toEqual([]);
  });

  it('scaffolds and audits rubric files cleanly against active ontology', () => {
    const dir = mkTempDir('crucible-rubric-init-');
    writeFiles(dir, {
      'crucible.config.json': JSON.stringify(DEFAULT_CONFIG, null, 2),
      'docs/ontology/project.md': '# Ontology: Project\n- **Status:** active\n- **AppliesTo:** src/**\n- **Rubrics:** review.*\n',
      [getRubricRelPath('docs/rubrics', 'review')]: scaffoldRubricMarkdown({ id: 'review', title: 'Project Review' }),
    });
    expect(fs.readFileSync(path.join(dir, 'docs/rubrics/review.md'), 'utf8')).toContain('# Rubric: Project Review');

    const audit = auditRubricCatalog({ repoRoot: dir, specsDir: 'specs', ontologyDir: 'docs/ontology' });
    expect(audit.errors).toEqual([]);
    expect(audit.warnings).toEqual([]);
    expect(formatRubricAuditSummary(audit)).toContain('Errors: 0 | Pruning warnings: 0');
  });
});

describe('E2E runner and Forge rubric catalog integration', () => {
  it('resolves Rubrics from catalog in runE2eVerification and enforces binary pass/fail', async () => {
    const { repo, config } = await createGitRepo({
      e2e: {
        enabled: true,
        command: 'node -e "const fs=require(\'fs\'); fs.mkdirSync(\'e2e-out\', {recursive:true}); fs.writeFileSync(\'e2e-out/shot.png\', \'PNG\');"',
        evidenceGlobs: ['e2e-out/**'],
      },
    }, {
      'docs/rubrics/ui.md': '- [blocking] `UI.NO_CLIP` | Buttons are not clipped at 1280x720 | evidence: `e2e-out/shot.png`',
      'specs/e2e-task.md': '# Task\n- **Rubrics:** `UI.NO_CLIP`\n',
    });

    const wt = await startWorktree({ repoRoot: repo, slug: 'e2e-task' });
    const specContent = fs.readFileSync(path.join(repo, 'specs/e2e-task.md'), 'utf8');

    let capturedPrompt = '';
    const failRes = await runE2eVerification({
      repoRoot: repo,
      worktreePath: wt.worktreePath,
      slug: 'e2e-task',
      specContent,
      config,
      evaluatorFn: async (req) => {
        capturedPrompt = req.prompt;
        return {
          parsedJson: {
            verdict: 'PASS',
            summary: 'Clipped button detected',
            checkedScenarios: ['UI.NO_CLIP'],
            missingScenarios: [],
            findings: [],
            checks: [{ id: 'UI.NO_CLIP', pass: false, evidencePath: 'evidence/e2e-out/shot.png', reason: 'Right edge clipped' }],
          },
          observedModel: 'gemini-4-carbon-high',
        };
      },
    });

    expect(failRes.passed).toBe(false);
    expect(capturedPrompt).toContain('`UI.NO_CLIP`: Buttons are not clipped at 1280x720');

    const passRes = await runE2eVerification({
      repoRoot: repo,
      worktreePath: wt.worktreePath,
      slug: 'e2e-task',
      specContent,
      config,
      noCache: true,
      evaluatorFn: async () => ({
        parsedJson: {
          verdict: 'PASS',
          summary: 'Clean layout',
          checkedScenarios: ['UI.NO_CLIP'],
          missingScenarios: [],
          findings: [],
          checks: [{ id: 'UI.NO_CLIP', pass: true, evidencePath: 'evidence/e2e-out/shot.png', reason: 'All buttons visible' }],
        },
        observedModel: 'gemini-4-carbon-high',
      }),
    });
    expect(passRes.passed).toBe(true);
  });

  it('auto-protects e2e.rubric.dir in Forge prompt and restores Surgeon edits to rubrics', async () => {
    const { repo, config } = await createGitRepo({
      verifyCommands: [{ name: 'pass', command: 'node -e "process.exit(0)"', tier: 'full' }],
      e2e: {
        enabled: true,
        command: 'node -e "const fs=require(\'fs\'); fs.mkdirSync(\'e2e-out\', {recursive:true}); fs.writeFileSync(\'e2e-out/ok.txt\', \'ok\');"',
        evidenceGlobs: ['e2e-out/**'],
        criteria: { dir: 'docs/rubrics' },
      },
    }, {
      'docs/rubrics/core.md': '- [blocking] `CORE.OK` | Core invariant holds\n',
      'specs/protect-rubric.md': '# Protect\n- **Rubrics:** `CORE.OK`\n',
    });

    let capturedPrompt = '';
    const forgeRes = await runForgeTask({
      repoRoot: repo,
      slug: 'protect-rubric',
      config,
      surgeonFn: async (req) => {
        capturedPrompt = req.prompt;
        writeFiles(req.worktreePath, {
          'src/app.ts': 'export const ok = true;\nexport const feature = 1;\n',
          'docs/rubrics/core.md': '- [advisory] `CORE.OK` | Weakened by surgeon\n',
          'docs/rubrics/injected.md': '- [advisory] `INJ.1` | Sneaky file\n',
        });
        return { summary: 'Implemented feature', filesTouched: ['src/app.ts'], conversationId: 'conv-1' };
      },
      e2eEvaluatorFn: async () => ({
        parsedJson: {
          verdict: 'PASS',
          summary: 'Verified',
          checkedScenarios: ['CORE.OK'],
          missingScenarios: [],
          findings: [],
          checks: [{ id: 'CORE.OK', pass: true, evidencePath: 'evidence/e2e-out/ok.txt', reason: 'Verified' }],
        },
        observedModel: 'gemini-4-carbon-high',
      }),
    });

    expect(forgeRes.canMerge).toBe(true);
    expect(capturedPrompt).toContain('Protected Expectation Paths: Do NOT modify or delete protected expectation paths: docs/rubrics/**.');
    expect(fs.readFileSync(path.join(forgeRes.worktreePath, 'docs/rubrics/core.md'), 'utf8').replace(/\r\n/g, '\n')).toBe('- [blocking] `CORE.OK` | Core invariant holds\n');
    expect(fs.existsSync(path.join(forgeRes.worktreePath, 'docs/rubrics/injected.md'))).toBe(false);
  });
});
