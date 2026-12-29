import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { PassThrough } from 'node:stream';
import type { ChildProcess, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG, loadConfig, parseE2eConfig } from '../../../src/config.js';
import {
  parseE2eCheckLine as parseE2eCheckLineDirect,
  parseSpecE2eChecks as parseSpecE2eChecksDirect,
} from '../../../src/verification/evidence/e2e-check-parser.js';
import {
  selectPrioritizedEvidence,
  shouldAttachMediaForSemanticChecks,
  stageAndDispatchMultimodalEval,
  summarizeEvidenceMedia,
} from '../../../src/verification/visual/multimodal-evidence.js';
import {
  buildE2eEvalJsonSchema,
  buildE2eEvalPrompt,
  collectE2eEvidence,
  E2E_EVAL_JSON_SCHEMA,
  evaluateDeterministicE2eObservations,
  expandE2eSlugTemplate,
  getE2eArchiveManifestRelPath,
  getE2eEvidenceDirRelPath,
  getE2eReportRelPath,
  parseE2eCheckLine,
  parseE2eEvalOutput,
  parseSpecE2eChecks,
  readE2eArchiveManifest,
  readE2eResultRecord,
  resolveE2eEvaluator,
  runE2eVerification,
  shouldRunE2e,
  shouldRunMultimodalE2eReview,
  specHasE2eSection,
} from '../../../src/verification/evidence/e2e-runner.js';
import { invokeAgyReadOnlyJson } from '../../../src/execution/runners/agy-runner.js';
import type { CrucibleConfig, E2eCheckItem } from '../../../src/types.js';
import { assertWorktreeClean, runGit, startWorktree } from '../../../src/execution/worktree/worktree.js';

const tempDirs: string[] = [];

function mkTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function createE2eGitRepo(e2eConfig: CrucibleConfig['e2e']): Promise<{ repo: string; config: CrucibleConfig }> {
  const repo = mkTempDir('crucible-e2e-repo-');
  await runGit(repo, ['init', '-b', 'main']);
  await runGit(repo, ['config', 'user.name', 'Crucible E2E Test']);
  await runGit(repo, ['config', 'user.email', 'e2e@crucible.local']);
  const config: CrucibleConfig = { ...structuredClone(DEFAULT_CONFIG), ...(e2eConfig ? { e2e: e2eConfig } : {}) };
  fs.writeFileSync(path.join(repo, 'crucible.config.json'), JSON.stringify(config, null, 2));
  fs.writeFileSync(path.join(repo, '.gitignore'), '.crucible-runtime/\n');
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'specs'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'src', 'app.ts'), 'export const SECRET_SOURCE = "repo-only";\n');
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

describe('e2e config parsing, helpers, and shouldRunE2e', () => {
  it('parses valid e2e configs, omits when absent, and rejects invalid fields', () => {
    const dir = mkTempDir('crucible-e2e-cfg-');
    expect(loadConfig(dir).e2e).toBeUndefined();

    for (const e2e of [
      { command: 'node e2e.mjs', evidenceGlobs: ['e2e-out/${slug}/**'], protectedPaths: ['tests/e2e/**', 'fixtures/*.png'], whenChanged: ['src/**'], requireEvidence: true, maxEvidenceFiles: 8, maxTextBytesPerFile: 4096, maxMediaFiles: 4, maxMediaBytes: 2048, timeoutMs: 30000, evaluator: { provider: 'agy', model: 'gemini-4-carbon-high', effort: 'high' }, textEvaluator: { provider: 'agy', model: 'gemini-helium-high', effort: 'low' }, minBlockingSeverity: 5, maxFixes: 2 },
      { command: 'node e2e-only.mjs', maxMediaFiles: 0, maxMediaBytes: 1 },
      { command: 'node e2e-unlimited.mjs', timeoutMs: 0 },
      { evidenceGlobs: ['artifacts/**'] },
      { enabled: false },
    ]) {
      fs.writeFileSync(path.join(dir, 'crucible.config.json'), JSON.stringify({ e2e }));
      const loaded = loadConfig(dir);
      expect(loaded.e2e).toBeDefined();
      expect(loaded.e2e?.enabled).toBe(e2e.enabled ?? true);
      expect(loaded.e2e?.protectedPaths).toEqual(e2e.protectedPaths);
      expect(loaded.e2e?.maxMediaFiles).toBe(e2e.maxMediaFiles);
      expect(loaded.e2e?.maxMediaBytes).toBe(e2e.maxMediaBytes);
      expect(loaded.e2e?.timeoutMs).toBe(e2e.timeoutMs);
      expect(loaded.e2e?.textEvaluator).toEqual(e2e.textEvaluator);
    }
    expect(parseE2eConfig(undefined)).toBeUndefined();

    const invalidCases: Array<[unknown, RegExp]> = [
      [{}, /command or non-empty evidenceGlobs/],
      [{ enabled: 'yes' }, /boolean/],
      [{ evidenceGlobs: ['../escape/**'] }, /unsafe path segment/],
      [{ evidenceGlobs: ['/abs/path/**'] }, /safe repo-relative glob/],
      [{ evidenceGlobs: ['C:/win/abs/**'] }, /safe repo-relative glob/],
      [{ evidenceGlobs: ['bad\0glob'] }, /NUL/],
      [{ command: 'ok', protectedPaths: 'tests/e2e/**' }, /must be an array/],
      [{ command: 'ok', protectedPaths: ['../escape/**'] }, /unsafe path segment/],
      [{ command: 'ok', protectedPaths: ['/abs/path/**'] }, /safe repo-relative glob/],
      [{ command: 'ok', protectedPaths: ['C:/win/abs/**'] }, /safe repo-relative glob/],
      [{ command: 'ok', protectedPaths: ['.git/hooks/**'] }, /unsafe path segment/],
      [{ command: 'ok', protectedPaths: ['bad\0path'] }, /NUL/],
      [{ command: 'ok', minBlockingSeverity: 6 }, /between 1 and 5/],
      [{ command: 'ok', minBlockingSeverity: 0 }, /integer >= 1/],
      [{ command: 'ok', maxFixes: -1 }, /integer >= 0/],
      [{ command: 'ok', maxFixes: 1.5 }, /integer >= 0/],
      [{ command: 'ok', maxMediaFiles: -1 }, /e2e\.maxMediaFiles must be an integer >= 0/],
      [{ command: 'ok', maxMediaFiles: 1.5 }, /e2e\.maxMediaFiles must be an integer >= 0/],
      [{ command: 'ok', maxMediaFiles: '2' }, /e2e\.maxMediaFiles must be an integer >= 0/],
      [{ command: 'ok', maxMediaBytes: 0 }, /e2e\.maxMediaBytes must be an integer >= 1/],
      [{ command: 'ok', maxMediaBytes: -10 }, /e2e\.maxMediaBytes must be an integer >= 1/],
      [{ command: 'ok', maxMediaBytes: 2.5 }, /e2e\.maxMediaBytes must be an integer >= 1/],
      [{ command: 'ok', maxMediaBytes: '100' }, /e2e\.maxMediaBytes must be an integer >= 1/],
      [{ command: 'ok', timeoutMs: -1 }, /e2e\.timeoutMs must be an integer >= 0/],
      [{ command: 'ok', timeoutMs: 1.5 }, /e2e\.timeoutMs must be an integer >= 0/],
      [{ command: 'ok', timeoutMs: '0' }, /e2e\.timeoutMs must be an integer >= 0/],
      [{ command: 'ok', evaluator: { provider: 'bad', model: 'm', effort: 'e' } }, /provider/],
      [{ command: 'ok', textEvaluator: { provider: 'bad', model: 'm', effort: 'e' } }, /e2e\.textEvaluator\.provider/],
    ];
    for (const [badE2e, pattern] of invalidCases) {
      fs.writeFileSync(path.join(dir, 'crucible.config.json'), JSON.stringify({ e2e: badE2e }));
      expect(() => loadConfig(dir)).toThrow(pattern);
    }
  });

  it('evaluates shouldRunE2e, slug template expansion, and specHasE2eSection', () => {
    expect(expandE2eSlugTemplate('out/${slug}/shot-${slug}.png', 'ui-flow')).toBe('out/ui-flow/shot-ui-flow.png');
    expect(() => expandE2eSlugTemplate('out/${slug}', '../bad')).toThrow(/Invalid slug/);
    expect(specHasE2eSection('## E2E Scenarios\n- login')).toBe(true);
    expect(specHasE2eSection('### End-to-End (E2E)\n- flow')).toBe(true);
    expect(specHasE2eSection('## Acceptance Criteria\n- fast')).toBe(false);

    const base = structuredClone(DEFAULT_CONFIG);
    const withFilter: CrucibleConfig = { ...base, e2e: { enabled: true, command: 'ok', whenChanged: ['src/ui/**', 'assets/*.png'] } };
    expect(shouldRunE2e(base, ['src/a.ts'])).toBe(false);
    expect(shouldRunE2e({ ...base, e2e: { enabled: false } }, ['src/ui/a.ts'])).toBe(false);
    expect(shouldRunE2e(withFilter, ['src/ui/a.ts'], true)).toBe(false);
    expect(shouldRunE2e(withFilter, ['src\\ui\\a.ts'])).toBe(true);
    expect(shouldRunE2e(withFilter, ['docs/readme.md'])).toBe(false);
    expect(shouldRunE2e({ ...base, e2e: { enabled: true, command: 'ok' } }, ['docs/readme.md'])).toBe(true);
  });
});

describe('invokeAgyReadOnlyJson', () => {
  it('validates cwd and runs agy with allowEdits=false', async () => {
    const dir = mkTempDir('crucible-agy-ro-');
    await expect(invokeAgyReadOnlyJson({ cwd: path.join(dir, 'missing'), model: 'm', effort: 'high', prompt: 'p', jsonSchema: {}, timeoutMs: 5000 })).rejects.toThrow(/does not exist/);

    let capturedArgs: string[] = [];
    let capturedCwd = '';
    const fakeSpawn = ((_cmd: string, args: string[], opts: Record<string, unknown>) => {
      capturedArgs = args;
      capturedCwd = String(opts['cwd']);
      const child = new EventEmitter() as unknown as ChildProcess & { stdin: PassThrough; stdout: PassThrough; stderr: PassThrough; exitCode: number | null };
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.exitCode = null;
      child.stdin.on('finish', () => {
        queueMicrotask(() => {
          child.stdout.write([
            JSON.stringify({ event: 'init', init: { conversation_id: 'ro-1', model: 'gemini-4-carbon-high' } }),
            JSON.stringify({ event: 'result', result: { conversation_id: 'ro-1', structured_output: { verdict: 'PASS' }, usage: { input_tokens: 10, output_tokens: 5 } } }),
          ].join('\n'));
          child.stdout.end();
          child.stderr.end();
          child.exitCode = 0;
          child.emit('close', 0);
        });
      });
      return child;
    }) as unknown as typeof spawn;

    const res = await invokeAgyReadOnlyJson(
      { cwd: dir, model: 'gemini-4-carbon-high', effort: 'high', prompt: 'eval', jsonSchema: { type: 'object' }, timeoutMs: 5000 },
      { executablePath: 'fake-agy', spawnImpl: fakeSpawn },
    );
    expect(res.parsedJson).toEqual({ verdict: 'PASS' });
    expect(res.observedModel).toBe('gemini-4-carbon-high');
    expect(capturedCwd).toBe(dir);
    expect(capturedArgs).not.toContain('--dangerously-skip-permissions');
  });
});

describe('parseE2eEvalOutput and runE2eVerification', () => {
  it('enforces Top-2 severity gating and synthesizes blocking finding on missingScenarios', () => {
    const advisory = parseE2eEvalOutput({
      verdict: 'FAIL',
      summary: 'Minor spacing issue only',
      checkedScenarios: ['login'],
      missingScenarios: [],
      findings: [{ id: 'V1', severity: 3, category: 'visual-defect', evidencePath: 'evidence/a.png', summary: '1px shift', action: 'nudge' }],
    }, 4);
    expect(advisory.passed).toBe(true);
    expect(advisory.output.verdict).toBe('PASS');
    expect(advisory.blockingFindings).toEqual([]);

    const blocking = parseE2eEvalOutput({
      verdict: 'PASS',
      summary: 'Crash observed',
      checkedScenarios: ['login'],
      missingScenarios: [],
      findings: [{ id: 'F1', severity: 4, category: 'crash-or-error', evidencePath: 'evidence/err.log', summary: 'Unhandled rejection', action: 'Fix handler' }],
    }, 4);
    expect(blocking.passed).toBe(false);
    expect(blocking.output.verdict).toBe('FAIL');
    expect(blocking.blockingFindings).toHaveLength(1);

    const missing = parseE2eEvalOutput({
      verdict: 'PASS',
      summary: 'Partial coverage',
      checkedScenarios: ['login'],
      missingScenarios: ['checkout flow'],
      findings: [],
    }, 4);
    expect(missing.passed).toBe(false);
    expect(missing.output.verdict).toBe('FAIL');
    expect(missing.blockingFindings[0]).toMatchObject({ severity: 4, category: 'coverage-gap' });
  });

  it('fails fast on e2e.command error, skips evaluator, and keeps worktree clean', async () => {
    const { repo, config } = await createE2eGitRepo({
      command: 'node -e "const fs=require(\'fs\'); fs.mkdirSync(\'e2e-out\', {recursive:true}); fs.writeFileSync(\'e2e-out/fail.log\', process.env.CRUCIBLE_E2E_SLUG); process.exit(2)"',
      evidenceGlobs: ['e2e-out/**'],
    });
    fs.writeFileSync(path.join(repo, 'specs', 'cmd-fail.md'), '# Cmd Fail\nTest.');
    await runGit(repo, ['add', 'specs/cmd-fail.md']);
    await runGit(repo, ['commit', '-m', 'add cmd-fail spec']);
    const wt = await startWorktree({ repoRoot: repo, slug: 'cmd-fail' });

    let evalCalled = false;
    const res = await runE2eVerification({
      repoRoot: repo,
      worktreePath: wt.worktreePath,
      slug: 'cmd-fail',
      specContent: '# Cmd Fail\nTest.',
      config,
      evaluatorFn: async () => { evalCalled = true; throw new Error('should not be called'); },
    });

    expect(res.ran).toBe(true);
    expect(res.passed).toBe(false);
    expect(res.commandStep?.passed).toBe(false);
    expect(evalCalled).toBe(false);
    expect(fs.existsSync(path.join(repo, getE2eReportRelPath('cmd-fail')))).toBe(true);
    await assertWorktreeClean(wt.worktreePath, 'cmd-fail');
  });

  it('collects/caps/archives multimodal evidence, isolates staging dir, preserves preexisting dirty files, and writes report', async () => {
    const cmd = 'node -e "const fs=require(\'fs\'); const s=process.env.CRUCIBLE_E2E_SLUG; fs.mkdirSync(\'e2e-out/\'+s, {recursive:true}); fs.writeFileSync(\'e2e-out/\'+s+\'/a.png\', \'PNG\'); fs.writeFileSync(\'e2e-out/\'+s+\'/b.mp4\', \'MP4\'); fs.writeFileSync(\'e2e-out/\'+s+\'/c.json\', JSON.stringify({ok:true, pad:\'x\'.repeat(120)})); fs.writeFileSync(\'e2e-out/\'+s+\'/d.bin\', \'BIN\'); fs.writeFileSync(\'e2e-out/\'+s+\'/e.txt\', \'EXTRA\');"';
    const { repo, config } = await createE2eGitRepo({
      command: cmd,
      evidenceGlobs: ['e2e-out/${slug}/**', '.crucible-runtime/e2e-extra/**'],
      maxEvidenceFiles: 5,
      maxTextBytesPerFile: 40,
    });
    const wt = await startWorktree({ repoRoot: repo, slug: 'media-task', initSpec: true });
    fs.writeFileSync(path.join(wt.worktreePath, 'preexisting.txt'), 'keep-me');
    fs.mkdirSync(path.join(wt.worktreePath, '.crucible-runtime', 'e2e-extra'), { recursive: true });
    fs.writeFileSync(path.join(wt.worktreePath, '.crucible-runtime', 'e2e-extra', 'z-note.txt'), 'rt-note');

    const preCheck = collectE2eEvidence({ worktreePath: wt.worktreePath, globs: ['.crucible-runtime/e2e-extra/**'] });
    expect(preCheck.files.map((f) => f.relPath)).toEqual(['.crucible-runtime/e2e-extra/z-note.txt']);

    let stagedEntries: string[] = [];
    let stagedHasSrc = true;
    let capturedPrompt = '';
    let seenPromptFiles: string[] = [];
    const res = await runE2eVerification({
      repoRoot: repo,
      worktreePath: wt.worktreePath,
      slug: 'media-task',
      specContent: '# Media\n## E2E Scenarios\n- Render frame and log JSON.',
      config,
      evaluatorFn: async (req) => {
        stagedEntries = fs.readdirSync(req.stagingDir);
        stagedHasSrc = fs.existsSync(path.join(req.stagingDir, 'src')) || fs.existsSync(path.join(req.stagingDir, 'app.ts'));
        capturedPrompt = req.prompt;
        seenPromptFiles = req.evidenceFiles.map((f) => f.relPath);
        return {
          parsedJson: {
            verdict: 'PASS',
            summary: 'All multimodal checks passed',
            checkedScenarios: ['Render frame and log JSON'],
            missingScenarios: [],
            findings: [{ id: 'A1', severity: 2, category: 'visual-defect', evidencePath: 'evidence/e2e-out/media-task/a.png', summary: 'Minor shadow', action: 'Optional polish' }],
          },
          observedModel: 'gemini-4-carbon-high',
          usage: { inputTokens: 120, cachedInputTokens: 0, outputTokens: 30 },
        };
      },
    });

    expect(res.passed).toBe(true);
    expect(res.truncatedEvidenceCount).toBe(1);
    expect(seenPromptFiles).toHaveLength(5);
    expect(res.evidenceFiles.map((f) => f.kind)).toEqual(['text', 'image', 'video', 'text', 'binary', 'text']);
    expect(stagedEntries).toEqual(['evidence']);
    expect(stagedHasSrc).toBe(false);
    expect(capturedPrompt).toContain('truncated at 40/');
    expect(fs.existsSync(path.join(repo, getE2eEvidenceDirRelPath('media-task'), 'e2e-out', 'media-task', 'a.png'))).toBe(true);
    expect(fs.existsSync(path.join(repo, getE2eEvidenceDirRelPath('media-task'), 'e2e-out', 'media-task', 'e.txt'))).toBe(true);
    const reportMd = fs.readFileSync(path.join(repo, getE2eReportRelPath('media-task')), 'utf8');
    expect(reportMd).toContain('# E2E Verification Report: media-task');
    expect(reportMd).toContain('**Status:** PASS');
    expect(fs.existsSync(path.join(wt.worktreePath, 'preexisting.txt'))).toBe(true);
    expect(fs.existsSync(path.join(wt.worktreePath, 'e2e-out'))).toBe(false);
  });

  it('fails on missing required/spec E2E evidence and skips cleanly when optional', async () => {
    const { repo, config } = await createE2eGitRepo({ evidenceGlobs: ['e2e-out/**'], requireEvidence: false });
    const wt = await startWorktree({ repoRoot: repo, slug: 'missing-ev', initSpec: true });

    const skipped = await runE2eVerification({
      repoRoot: repo, worktreePath: wt.worktreePath, slug: 'missing-ev',
      specContent: '# Optional\n- Regular unit behavior.', config,
    });
    expect(skipped.passed).toBe(true);
    expect(skipped.evalStep?.detail).toBe('e2e-eval skipped (no evidence files)');

    const specRequired = await runE2eVerification({
      repoRoot: repo, worktreePath: wt.worktreePath, slug: 'missing-ev',
      specContent: '# Required by heading\n## E2E Verification\n- Capture screenshot.', config,
    });
    expect(specRequired.passed).toBe(false);
    expect(specRequired.evalStep?.detail).toContain('Missing required E2E evidence');

    const cfgRequired = await runE2eVerification({
      repoRoot: repo, worktreePath: wt.worktreePath, slug: 'missing-ev',
      specContent: '# Required by flag', config: { ...config, e2e: { ...config.e2e!, requireEvidence: true } },
    });
    expect(cfgRequired.passed).toBe(false);
    expect(cfgRequired.evalStep?.detail).toContain('Missing required E2E evidence');
  });
});

describe('E2E binary checklist parser, schema, reconciliation, and runner', () => {
  it('parses structured checklist items under E2E headings and rejects duplicate IDs', () => {
    const spec = [
      '# Spec',
      '## Acceptance Criteria',
      '- [blocking] `OUTSIDE-1` | Should not be parsed outside E2E',
      '## E2E Scenarios',
      '- Ordinary narrative bullet ignored',
      '- [blocking] `CHK-1` | Renders dashboard | evidence: `e2e-out/shot.png`',
      '### Nested Sub-Checks',
      '- [advisory] `CHK_2.sub` | Smooth animation | EVIDENCE: e2e-out/anim.mp4',
      '- `CHK-3` | Defaults to blocking without tag',
      '```md',
      '- [blocking] `FENCED-1` | Ignored inside code block',
      '```',
      '## Other Footer',
      '- [blocking] `AFTER-1` | Ignored after heading exit',
      '### End-to-End (E2E) Extras',
      '- [Advisory] `CHK-4` | Case-insensitive tag | evidence: ``',
      '### Another Subheading',
      '- [blocking] `AFTER-2` | Exited h3 E2E section',
    ].join('\n');

    expect(parseSpecE2eChecks(spec)).toEqual([
      { id: 'CHK-1', criterion: 'Renders dashboard', blocking: true, evidenceHint: 'e2e-out/shot.png' },
      { id: 'CHK_2.sub', criterion: 'Smooth animation', blocking: false, evidenceHint: 'e2e-out/anim.mp4' },
      { id: 'CHK-3', criterion: 'Defaults to blocking without tag', blocking: true },
      { id: 'CHK-4', criterion: 'Case-insensitive tag', blocking: false },
    ]);

    expect(() => parseSpecE2eChecks('## E2E\n- `DUP-1` | First\n- [advisory] `DUP-1` | Second')).toThrow(/Duplicate E2E check ID/);
  });

  it('re-exports e2e-check-parser identically and handles parseE2eCheckLine edge cases', () => {
    expect(parseE2eCheckLine).toBe(parseE2eCheckLineDirect);
    expect(parseSpecE2eChecks).toBe(parseSpecE2eChecksDirect);

    const cases: Array<{ name: string; line: string; expected: E2eCheckItem | null; expectNoEvidenceKey?: boolean }> = [
      {
        name: 'defaults to blocking without tag',
        line: '- `CHK-10` | Renders chart',
        expected: { id: 'CHK-10', criterion: 'Renders chart', blocking: true },
        expectNoEvidenceKey: true,
      },
      {
        name: 'parses explicit blocking tag with backticked evidence hint',
        line: '  - [BLOCKING] `ui.nav` | Nav visible | evidence: `e2e/nav.png`',
        expected: { id: 'ui.nav', criterion: 'Nav visible', blocking: true, evidenceHint: 'e2e/nav.png' },
      },
      {
        name: 'parses advisory tag with plain evidence hint',
        line: '- [Advisory] `perf_1` | Smooth scroll | EVIDENCE: e2e/scroll.mp4',
        expected: { id: 'perf_1', criterion: 'Smooth scroll', blocking: false, evidenceHint: 'e2e/scroll.mp4' },
      },
      {
        name: 'omits empty evidenceHint property',
        line: '- [blocking] `CHK-11` | Valid state | evidence: ``',
        expected: { id: 'CHK-11', criterion: 'Valid state', blocking: true },
        expectNoEvidenceKey: true,
      },
      { name: 'rejects plain narrative bullet', line: '- Just text', expected: null },
      { name: 'rejects empty criterion', line: '- [blocking] `CHK-12` |   ', expected: null },
      { name: 'rejects empty criterion before evidence tag', line: '- `CHK-13` | | evidence: out.json', expected: null },
      { name: 'rejects invalid leading ID punctuation', line: '- `.bad-id` | Criterion', expected: null },
    ];

    for (const tc of cases) {
      const actual = parseE2eCheckLineDirect(tc.line);
      expect(actual, tc.name).toEqual(tc.expected);
      if (tc.expectNoEvidenceKey && actual !== null) {
        expect('evidenceHint' in actual, tc.name).toBe(false);
      }
    }
  });

  it('decouples catalog modules from e2e-runner via type-only e2e-check-parser', () => {
    const readModuleLinks = (relSrcPath: string): {
      imports: Array<{ specifier: string; isTypeOnly: boolean }>;
      exports: Array<{ specifier: string; isTypeOnly: boolean }>;
    } => {
      const absPath = fileURLToPath(new URL(`../../../${relSrcPath}`, import.meta.url));
      const content = ts.sys.readFile(absPath);
      if (content === undefined) {
        throw new Error(`Unable to read source file: ${relSrcPath}`);
      }
      const sf = ts.createSourceFile(absPath, content, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
      const imports: Array<{ specifier: string; isTypeOnly: boolean }> = [];
      const exports: Array<{ specifier: string; isTypeOnly: boolean }> = [];
      for (const stmt of sf.statements) {
        if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
          imports.push({ specifier: stmt.moduleSpecifier.text, isTypeOnly: Boolean(stmt.importClause?.isTypeOnly) });
        } else if (ts.isExportDeclaration(stmt) && stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier)) {
          exports.push({ specifier: stmt.moduleSpecifier.text, isTypeOnly: stmt.isTypeOnly });
        }
      }
      return { imports, exports };
    };

    const parserLinks = readModuleLinks('src/verification/evidence/e2e-check-parser.ts');
    expect(parserLinks.imports.every((i) => i.isTypeOnly)).toBe(true);
    expect(parserLinks.exports).toEqual([]);
    const forbiddenParserTargets = new Set([
      './e2e-runner.js',
      './worktree.js',
      './state-snapshot.js',
      './rubric-catalog.js',
      './ontology-catalog.js',
    ]);
    for (const imp of parserLinks.imports) {
      expect(forbiddenParserTargets.has('./' + imp.specifier.split('/').pop()), imp.specifier).toBe(false);
    }

    for (const catalogFile of ['src/verification/review/rubric-catalog.ts', 'src/governance/ontology/ontology-catalog.ts']) {
      const links = readModuleLinks(catalogFile);
      expect(links.imports.some((i) => i.specifier.endsWith('/e2e-runner.js')), `${catalogFile} import`).toBe(false);
      expect(links.exports.some((e) => e.specifier.endsWith('/e2e-runner.js')), `${catalogFile} export`).toBe(false);
      expect(links.imports.some((i) => i.specifier.endsWith('/e2e-check-parser.js')), `${catalogFile} parser import`).toBe(true);
    }

    const runnerLinks = readModuleLinks('src/verification/evidence/e2e-runner.ts');
    expect(runnerLinks.exports.some((e) => e.specifier.endsWith('/e2e-check-parser.js'))).toBe(true);
  });

  it('builds dynamic JSON schema without mutating E2E_EVAL_JSON_SCHEMA and reconciles checklist outputs deterministically', () => {
    expect(buildE2eEvalJsonSchema(false)).toBe(E2E_EVAL_JSON_SCHEMA);
    const withChecks = buildE2eEvalJsonSchema(true);
    expect(withChecks).not.toBe(E2E_EVAL_JSON_SCHEMA);
    expect((withChecks['required'] as string[])).toContain('checks');
    expect((E2E_EVAL_JSON_SCHEMA['required'] as string[])).not.toContain('checks');

    const expected: E2eCheckItem[] = [
      { id: 'B1', criterion: 'Login succeeds', blocking: true },
      { id: 'B2', criterion: 'Session persists', blocking: true },
      { id: 'A1', criterion: 'Minor animation polish', blocking: false },
    ];

    const blocked = parseE2eEvalOutput({
      verdict: 'PASS',
      summary: 'LLM claimed pass despite failed blocking check and omitted B2',
      checkedScenarios: ['login'],
      missingScenarios: [],
      findings: [{ id: 'B1', severity: 4, category: 'functional-defect', evidencePath: 'evidence/login.json', summary: 'Existing B1 finding', action: 'Fix login' }],
      checks: [
        { id: 'A1', pass: false, evidencePath: 'evidence/anim.png', reason: 'Slight jitter' },
        { id: 'B1', pass: false, evidencePath: 'evidence/login.json', reason: 'HTTP 500' },
      ],
    }, 4, expected);

    expect(blocked.passed).toBe(false);
    expect(blocked.output.verdict).toBe('FAIL');
    expect(blocked.output.checks?.map((c) => c.id)).toEqual(['B1', 'B2', 'A1']);
    expect(blocked.output.checks?.[1]).toMatchObject({ id: 'B2', blocking: true, pass: false, evidencePath: 'missing' });
    expect(blocked.blockingFindings.map((f) => f.id)).toEqual(['B1', 'B2']);
    expect(blocked.blockingFindings.find((f) => f.id === 'B2')).toMatchObject({ category: 'coverage-gap', severity: 4 });
    expect(blocked.output.findings.filter((f) => f.id === 'B1')).toHaveLength(1);
    expect(blocked.output.findings.find((f) => f.id === 'A1')).toMatchObject({ severity: 3, category: 'spec-mismatch' });

    const advisoryOnlyFail = parseE2eEvalOutput({
      verdict: 'FAIL',
      summary: 'Only advisory failed',
      checkedScenarios: ['all'],
      missingScenarios: [],
      findings: [],
      checks: [
        { id: 'B1', pass: true, evidencePath: 'evidence/login.json', reason: 'OK' },
        { id: 'B2', pass: true, evidencePath: 'evidence/session.json', reason: 'OK' },
        { id: 'A1', pass: false, evidencePath: 'evidence/anim.png', reason: 'Minor' },
      ],
    }, 1, expected);
    expect(advisoryOnlyFail.passed).toBe(true);
    expect(advisoryOnlyFail.output.verdict).toBe('PASS');
    expect(advisoryOnlyFail.blockingFindings).toEqual([]);

    expect(() => parseE2eEvalOutput({
      verdict: 'PASS',
      summary: 'Duplicate check id',
      checkedScenarios: [],
      missingScenarios: [],
      findings: [],
      checks: [
        { id: 'B1', pass: true, evidencePath: 'a', reason: 'ok' },
        { id: 'B1', pass: false, evidencePath: 'b', reason: 'dup' },
      ],
    }, 4, expected)).toThrow(/Duplicate check ID/);
  });

  it('injects checklist into prompt/schema, writes Binary Checklist report table, and rejects duplicate extraChecks', async () => {
    const { repo, config } = await createE2eGitRepo({
      command: 'node -e "const fs=require(\'fs\'); fs.mkdirSync(\'e2e-out\', {recursive:true}); fs.writeFileSync(\'e2e-out/out.json\', JSON.stringify({ok:true}));"',
      evidenceGlobs: ['e2e-out/**'],
    });
    const specContent = '# Checklist Spec\n## E2E Checklist\n- [blocking] `E2E-1` | Output JSON is valid | evidence: `e2e-out/out.json`';
    fs.writeFileSync(path.join(repo, 'specs', 'chk-task.md'), specContent);
    await runGit(repo, ['add', 'specs/chk-task.md']);
    await runGit(repo, ['commit', '-m', 'add checklist spec']);
    const wt = await startWorktree({ repoRoot: repo, slug: 'chk-task' });

    await expect(runE2eVerification({
      repoRoot: repo,
      worktreePath: wt.worktreePath,
      slug: 'chk-task',
      specContent,
      config,
      extraChecks: [{ id: 'E2E-1', criterion: 'Duplicate', blocking: true }],
    })).rejects.toThrow(/Duplicate E2E check ID/);

    let capturedPrompt = '';
    let capturedSchema: Record<string, unknown> = {};
    const res = await runE2eVerification({
      repoRoot: repo,
      worktreePath: wt.worktreePath,
      slug: 'chk-task',
      specContent,
      config,
      extraChecks: [{ id: 'EXTRA-1', criterion: 'Latency under 200ms', blocking: false }],
      evaluatorFn: async (req) => {
        capturedPrompt = req.prompt;
        capturedSchema = req.jsonSchema;
        return {
          parsedJson: {
            verdict: 'PASS',
            summary: 'Checklist failed on E2E-1 despite PASS verdict',
            checkedScenarios: ['E2E-1'],
            missingScenarios: [],
            findings: [],
            checks: [
              { id: 'E2E-1', pass: false, evidencePath: 'evidence/e2e-out/out.json', reason: 'Missing field | extra' },
              { id: 'EXTRA-1', pass: true, evidencePath: 'evidence/e2e-out/out.json', reason: '50ms' },
            ],
          },
          observedModel: 'gemini-4-carbon-high',
        };
      },
    });

    expect(res.passed).toBe(false);
    expect(capturedPrompt).toContain('## Binary Evaluation Checklist');
    expect(capturedPrompt).toContain('`E2E-1`: Output JSON is valid');
    expect(capturedPrompt).toContain('`EXTRA-1`: Latency under 200ms');
    expect((capturedSchema['required'] as string[])).toContain('checks');

    const reportMd = fs.readFileSync(path.join(repo, getE2eReportRelPath('chk-task')), 'utf8');
    expect(reportMd).toContain('## Binary Checklist');
    expect(reportMd).toContain('| `E2E-1` | blocking | FAIL | `evidence/e2e-out/out.json` | Missing field \\| extra |');
    expect(reportMd).toContain('| `EXTRA-1` | advisory | PASS | `evidence/e2e-out/out.json` | 50ms |');
  });
});

describe('E2E provider capability gating and modality routing', () => {
  it('tailors buildE2eEvalPrompt instructions by provider while keeping agy default unchanged', () => {
    const stage = mkTempDir('crucible-e2e-prompt-');
    const evDir = path.join(stage, 'evidence');
    fs.mkdirSync(evDir, { recursive: true });
    fs.writeFileSync(path.join(evDir, 'out.txt'), 'hello');
    const files = [{ relPath: 'out.txt', stagedRelPath: 'evidence/out.txt', kind: 'text' as const, bytes: 5 }];
    const base = { slug: 'p', specContent: '# Spec', evidenceFiles: files, truncatedCount: 0, stagingDir: stage, maxTextBytesPerFile: 1024 };

    const agyPrompt = buildE2eEvalPrompt(base);
    expect(agyPrompt).toBe(buildE2eEvalPrompt({ ...base, provider: 'agy' }));
    expect(agyPrompt).toContain('staged evidence files under `evidence/`');

    const codexPrompt = buildE2eEvalPrompt({ ...base, provider: 'codex' });
    expect(codexPrompt).toContain('attached staged images, and the inline text evidence excerpts');
    expect(codexPrompt).not.toContain('video (`.mp4`');

    const claudePrompt = buildE2eEvalPrompt({ ...base, provider: 'claude' });
    expect(claudePrompt).toContain('specification below and the inline text evidence excerpts');
    expect(claudePrompt).not.toContain('staged evidence files under `evidence/`');
  });

  it('enforces capability guards for codex and claude providers and passes staged images + stagingDir to codex', async () => {
    const setupCase = async (slug: string, provider: 'codex' | 'claude', files: Record<string, string>, extraCfg: Partial<NonNullable<CrucibleConfig['e2e']>> = {}) => {
      const { repo, config } = await createE2eGitRepo({
        evidenceGlobs: ['e2e-out/**'],
        evaluator: { provider, model: 'test-model', effort: 'high' },
        ...extraCfg,
      });
      const wt = await startWorktree({ repoRoot: repo, slug, initSpec: true });
      fs.mkdirSync(path.join(wt.worktreePath, 'e2e-out'), { recursive: true });
      for (const [name, content] of Object.entries(files)) {
        fs.writeFileSync(path.join(wt.worktreePath, 'e2e-out', name), content);
      }
      return { repo, wt, config };
    };

    const okEval = {
      parsedJson: { verdict: 'PASS', summary: 'Verified', checkedScenarios: ['s1'], missingScenarios: [], findings: [] },
      observedModel: 'test-model/high',
    };

    // Codex fails fast on video and binary
    for (const [slug, file] of [['cdx-vid', 'demo.mp4'], ['cdx-bin', 'blob.bin']] as const) {
      const { repo, wt, config } = await setupCase(slug, 'codex', { [file]: 'DATA' });
      await expect(runE2eVerification({
        repoRoot: repo, worktreePath: wt.worktreePath, slug, specContent: '# Spec', config,
        multimodalReview: true,
        providerRunners: { codex: async () => okEval },
      })).rejects.toThrow(/provider="codex".*video\/binary.*provider: "agy"/i);
    }

    // Codex succeeds on image + text and receives stagingDir + staged image path
    {
      const { repo, wt, config } = await setupCase('cdx-ok', 'codex', { 'shot.png': 'PNG', 'log.txt': 'ok' });
      let seenCwd = '';
      let seenImages: string[] = [];
      const res = await runE2eVerification({
        repoRoot: repo, worktreePath: wt.worktreePath, slug: 'cdx-ok', specContent: '# Spec', config,
        multimodalReview: true,
        providerRunners: {
          codex: async (req) => { seenCwd = req.cwd; seenImages = req.images ?? []; return okEval; },
        },
      });
      expect(res.passed).toBe(true);
      expect(seenCwd).toBeTruthy();
      expect(seenImages).toEqual([path.join(seenCwd, 'evidence', 'e2e-out', 'shot.png')]);
    }

    // Claude fails fast on image, video, truncatedCount > 0, and oversized inline text
    const claudeFailCases: Array<{ slug: string; files: Record<string, string>; extra?: Partial<NonNullable<CrucibleConfig['e2e']>> }> = [
      { slug: 'cld-img', files: { 'shot.png': 'PNG' } },
      { slug: 'cld-vid', files: { 'clip.webm': 'WEBM' } },
      { slug: 'cld-cap', files: { 'a.txt': '1', 'b.txt': '2' }, extra: { maxEvidenceFiles: 1 } },
      { slug: 'cld-trunc', files: { 'big.log': 'x'.repeat(50) }, extra: { maxTextBytesPerFile: 20 } },
    ];
    for (const c of claudeFailCases) {
      const { repo, wt, config } = await setupCase(c.slug, 'claude', c.files, c.extra);
      await expect(runE2eVerification({
        repoRoot: repo, worktreePath: wt.worktreePath, slug: c.slug, specContent: '# Spec', config,
        multimodalReview: true,
        providerRunners: { claude: async () => okEval },
      })).rejects.toThrow(/provider="claude".*--tools ""/i);
    }

    // Claude succeeds on small fully-inlined text
    {
      const { repo, wt, config } = await setupCase('cld-ok', 'claude', { 'out.json': '{"ok":true}' });
      let claudeCalled = false;
      const res = await runE2eVerification({
        repoRoot: repo, worktreePath: wt.worktreePath, slug: 'cld-ok', specContent: '# Spec', config,
        multimodalReview: true,
        providerRunners: { claude: async () => { claudeCalled = true; return okEval; } },
      });
      expect(claudeCalled).toBe(true);
      expect(res.passed).toBe(true);
    }
  });

  it.each([
    { slug: 'eval-timeout-default', evaluatorTimeoutOverride: undefined, expectedTimeoutMs: DEFAULT_CONFIG.evaluatorTimeoutMs },
    { slug: 'eval-timeout-explicit', evaluatorTimeoutOverride: 45_000, expectedTimeoutMs: 45_000 },
  ])('decouples evalTimeoutMs from e2e.timeoutMs ($slug)', async ({ slug, evaluatorTimeoutOverride, expectedTimeoutMs }) => {
    const { repo, config } = await createE2eGitRepo({
      evidenceGlobs: ['e2e-out/**'],
      timeoutMs: 120_000,
      evaluator: {
        provider: 'agy',
        model: 'gemini-4-carbon-high',
        effort: 'high',
        ...(evaluatorTimeoutOverride !== undefined ? { timeoutMs: evaluatorTimeoutOverride } : {}),
      },
    });
    const wt = await startWorktree({ repoRoot: repo, slug, initSpec: true });
    fs.mkdirSync(path.join(wt.worktreePath, 'e2e-out'), { recursive: true });
    fs.writeFileSync(path.join(wt.worktreePath, 'e2e-out', 'out.json'), '{"ok":true}');

    let receivedTimeoutMs: number | undefined;
    const res = await runE2eVerification({
      repoRoot: repo,
      worktreePath: wt.worktreePath,
      slug,
      specContent: '# Spec',
      config,
      noCache: true,
      evaluatorFn: async (req) => {
        receivedTimeoutMs = req.timeoutMs;
        return {
          parsedJson: { verdict: 'PASS', summary: 'Verified', checkedScenarios: ['s1'], missingScenarios: [], findings: [] },
          observedModel: 'gemini-4-carbon-high',
        };
      },
    });

    expect(res.passed).toBe(true);
    expect(receivedTimeoutMs).toBe(expectedTimeoutMs);
  });
});

describe('multimodal evidence prioritization, caps, and dispatch', () => {
  const sampleFiles = [
    { relPath: 'out/a-first.png', kind: 'image' as const, bytes: 100 },
    { relPath: 'out/b-second.mp4', kind: 'video' as const, bytes: 300 },
    { relPath: 'out/c-log.json', kind: 'text' as const, bytes: 50_000 },
    { relPath: 'out/d-target-Shot.png', kind: 'image' as const, bytes: 120 },
    { relPath: 'out/e-notes.txt', kind: 'text' as const, bytes: 200 },
  ];

  it.each([
    {
      name: 'exact path hint wins ahead of lexicographic order',
      hints: ['evidence/out/d-target-Shot.png'],
      maxFiles: 3,
      maxMediaFiles: 6,
      maxMediaBytes: 10_000,
      expectedSelected: ['out/d-target-Shot.png', 'out/a-first.png', 'out/b-second.mp4'],
      expectedTruncated: 2,
      expectedOmittedMedia: 0,
      expectedMediaCount: 3,
      expectedMediaBytes: 520,
    },
    {
      name: 'basename and case-insensitive substring prioritize matching files',
      hints: ['target-shot'],
      maxFiles: 2,
      maxMediaFiles: 6,
      maxMediaBytes: 10_000,
      expectedSelected: ['out/d-target-Shot.png', 'out/a-first.png'],
      expectedTruncated: 3,
      expectedOmittedMedia: 1,
      expectedMediaCount: 2,
      expectedMediaBytes: 220,
    },
    {
      name: 'glob hint promotes matching media and respects maxMediaFiles without dropping text',
      hints: ['out/*-target-*.png'],
      maxFiles: 10,
      maxMediaFiles: 1,
      maxMediaBytes: 10_000,
      expectedSelected: ['out/d-target-Shot.png', 'out/c-log.json', 'out/e-notes.txt'],
      expectedTruncated: 2,
      expectedOmittedMedia: 2,
      expectedMediaCount: 1,
      expectedMediaBytes: 120,
    },
    {
      name: 'maxMediaBytes skips oversized media without dropping text files',
      hints: [],
      maxFiles: 10,
      maxMediaFiles: 6,
      maxMediaBytes: 250,
      expectedSelected: ['out/a-first.png', 'out/c-log.json', 'out/d-target-Shot.png', 'out/e-notes.txt'],
      expectedTruncated: 1,
      expectedOmittedMedia: 1,
      expectedMediaCount: 2,
      expectedMediaBytes: 220,
    },
    {
      name: 'maxMediaFiles=0 drops all media while preserving all text files',
      hints: ['out/a-first.png'],
      maxFiles: 10,
      maxMediaFiles: 0,
      maxMediaBytes: 10_000,
      expectedSelected: ['out/c-log.json', 'out/e-notes.txt'],
      expectedTruncated: 3,
      expectedOmittedMedia: 3,
      expectedMediaCount: 0,
      expectedMediaBytes: 0,
    },
  ])('selectPrioritizedEvidence: $name', (tc) => {
    const res = selectPrioritizedEvidence({
      files: sampleFiles,
      evidenceHints: tc.hints,
      maxFiles: tc.maxFiles,
      maxMediaFiles: tc.maxMediaFiles,
      maxMediaBytes: tc.maxMediaBytes,
    });
    expect(res.selected.map((f) => f.relPath)).toEqual(tc.expectedSelected);
    expect(res.truncatedCount).toBe(tc.expectedTruncated);
    expect(res.omittedMediaCount).toBe(tc.expectedOmittedMedia);
    expect(res.mediaFileCount).toBe(tc.expectedMediaCount);
    expect(res.mediaBytes).toBe(tc.expectedMediaBytes);
  });

  it('stageAndDispatchMultimodalEval skips temp dir when no staging needed and enforces provider capabilities', async () => {
    const sourceRoot = mkTempDir('crucible-mm-src-');
    fs.writeFileSync(path.join(sourceRoot, 'shot.png'), 'PNGDATA');
    fs.writeFileSync(path.join(sourceRoot, 'clip.mp4'), 'MP4DATA');
    fs.writeFileSync(path.join(sourceRoot, 'log.txt'), 'ok');
    const okRes = { parsedJson: { ok: true }, observedModel: 'm' };

    let tempCalled = false;
    const fast = await stageAndDispatchMultimodalEval({
      sourceRoot,
      files: [],
      provider: 'claude',
      model: 'm',
      effort: 'low',
      jsonSchema: {},
      timeoutMs: 5000,
      env: {},
      buildPrompt: () => 'prompt-only',
      providerRunners: { claude: async () => okRes },
      withTempDirImpl: async () => {
        tempCalled = true;
        throw new Error('should not allocate temp dir');
      },
    });
    expect(tempCalled).toBe(false);
    expect(fast.usedStaging).toBe(false);
    expect(fast.stagedFiles).toEqual([]);

    const agyCalls: Array<{ cwd: string }> = [];
    const agyRes = await stageAndDispatchMultimodalEval({
      sourceRoot,
      files: [
        { relPath: 'shot.png', kind: 'image', bytes: 7 },
        { relPath: 'clip.mp4', kind: 'video', bytes: 7 },
      ],
      provider: 'agy',
      model: 'm',
      effort: 'high',
      jsonSchema: {},
      timeoutMs: 5000,
      env: {},
      buildPrompt: ({ stagedFiles }) => stagedFiles.map((f) => f.stagedRelPath).join(','),
      providerRunners: {
        agyReadOnly: async (req) => {
          agyCalls.push({ cwd: req.cwd });
          expect(fs.existsSync(path.join(req.cwd, 'evidence', 'clip.mp4'))).toBe(true);
          return okRes;
        },
      },
    });
    expect(agyRes.usedStaging).toBe(true);
    expect(agyCalls).toHaveLength(1);

    await expect(
      stageAndDispatchMultimodalEval({
        sourceRoot,
        files: [{ relPath: 'clip.mp4', kind: 'video', bytes: 7 }],
        provider: 'codex',
        model: 'm',
        effort: 'high',
        jsonSchema: {},
        timeoutMs: 5000,
        env: {},
        contextLabel: 'semanticContracts.evaluator',
        buildPrompt: () => 'p',
        providerRunners: { codexReadOnly: async () => okRes },
      }),
    ).rejects.toThrow(/semanticContracts\.evaluator\.provider="codex".*video\/binary/i);

    await expect(
      stageAndDispatchMultimodalEval({
        sourceRoot,
        files: [{ relPath: 'shot.png', kind: 'image', bytes: 7 }],
        provider: 'claude',
        model: 'm',
        effort: 'high',
        jsonSchema: {},
        timeoutMs: 5000,
        env: {},
        buildPrompt: () => 'p',
        providerRunners: { claude: async () => okRes },
      }),
    ).rejects.toThrow(/provider="claude".*--tools ""/i);

    // Quick sanity on exported helper re-use
    expect(shouldAttachMediaForSemanticChecks([{ criterion: 'Check layout' }], 'auto')).toBe(true);
  });

  it.each([
    {
      name: 'explicit e2e.evaluator overrides text-only routing',
      hasMedia: false,
      patch: {
        e2e: { enabled: true, command: 'ok', evaluator: { provider: 'claude' as const, model: 'explicit-m', effort: 'medium', timeoutMs: 12_345 }, textEvaluator: { provider: 'agy' as const, model: 'text-m', effort: 'low' } },
        models: { quick: { provider: 'agy' as const, model: 'triage-m', effort: 'low' }, chat: { provider: 'agy' as const, model: 'consult-m', effort: 'medium' } },
      },
      expected: { provider: 'claude', model: 'explicit-m', effort: 'medium', timeoutMs: 12_345, routingTier: 'explicit' },
    },
    {
      name: 'explicit e2e.evaluator overrides media routing',
      hasMedia: true,
      patch: {
        e2e: { enabled: true, command: 'ok', evaluator: { provider: 'agy' as const, model: 'explicit-m', effort: 'high' } },
        models: { chat: { provider: 'agy' as const, model: 'consult-m', effort: 'medium' } },
      },
      expected: { provider: 'agy', model: 'explicit-m', effort: 'high', routingTier: 'explicit' },
    },
    {
      name: 'text-only prefers e2e.textEvaluator over models.quick',
      hasMedia: false,
      patch: {
        e2e: { enabled: true, command: 'ok', textEvaluator: { provider: 'agy' as const, model: 'text-m', effort: 'low', timeoutMs: 5_000 } },
        models: { quick: { provider: 'agy' as const, model: 'triage-m', effort: 'high' }, chat: { provider: 'agy' as const, model: 'consult-m', effort: 'medium' } },
      },
      expected: { provider: 'agy', model: 'text-m', effort: 'low', timeoutMs: 5_000, routingTier: 'text-lightweight' },
    },
    {
      name: 'text-only uses models.quick when textEvaluator omitted',
      hasMedia: false,
      patch: {
        models: { quick: { provider: 'agy' as const, model: 'triage-m', effort: 'high' }, chat: { provider: 'agy' as const, model: 'consult-m', effort: 'medium' } },
      },
      expected: { provider: 'agy', model: 'triage-m', effort: 'high', routingTier: 'text-lightweight' },
    },
    {
      name: 'text-only escalates to models.chat when textEvaluator and triage omitted',
      hasMedia: false,
      patch: {
        models: { chat: { provider: 'agy' as const, model: 'consult-m', effort: 'medium' } },
      },
      expected: { provider: 'agy', model: 'consult-m', effort: 'medium', routingTier: 'multimodal-standard' },
    },
    {
      name: 'text-only falls back to required evaluator when models omitted',
      hasMedia: false,
      patch: {},
      expected: {
        provider: DEFAULT_CONFIG.evaluators[0]!.provider,
        model: DEFAULT_CONFIG.evaluators[0]!.model,
        effort: DEFAULT_CONFIG.evaluators[0]!.effort,
        routingTier: 'fallback',
      },
    },
    {
      name: 'media skips textEvaluator and triage to use models.chat',
      hasMedia: true,
      patch: {
        e2e: { enabled: true, command: 'ok', textEvaluator: { provider: 'agy' as const, model: 'text-m', effort: 'low' } },
        models: { quick: { provider: 'agy' as const, model: 'triage-m', effort: 'high' }, chat: { provider: 'agy' as const, model: 'consult-m', effort: 'medium' } },
      },
      expected: { provider: 'agy', model: 'consult-m', effort: 'medium', routingTier: 'multimodal-standard' },
    },
    {
      name: 'media falls back to required evaluator when models.chat omitted',
      hasMedia: true,
      patch: {
        models: { quick: { provider: 'agy' as const, model: 'triage-m', effort: 'high' } },
      },
      expected: {
        provider: DEFAULT_CONFIG.evaluators[0]!.provider,
        model: DEFAULT_CONFIG.evaluators[0]!.model,
        effort: DEFAULT_CONFIG.evaluators[0]!.effort,
        routingTier: 'fallback',
      },
    },
  ])('resolveE2eEvaluator: $name', ({ hasMedia, patch, expected }) => {
    const cfg: CrucibleConfig = { ...structuredClone(DEFAULT_CONFIG), ...patch };
    expect(resolveE2eEvaluator(cfg, { hasMedia })).toEqual(expected);
  });

  it('routes E2E evaluator after evidence selection and records telemetry across report, JSON, return value, and cache hit', async () => {
    const { repo, config } = await createE2eGitRepo({ evidenceGlobs: ['e2e-out/**'] });
    const tieredConfig: CrucibleConfig = {
      ...config,
      models: {
        quick: { provider: 'agy', model: 'triage-lite', effort: 'low' },
        chat: { provider: 'agy', model: 'consult-vision', effort: 'medium' },
      },
    };
    const cases = [
      { slug: 'rt-text', files: { 'out.json': '{"ok":true}' }, expectedModel: 'triage-lite', expectedTier: 'text-lightweight', expectedCount: 0, expectedBytes: 0 },
      { slug: 'rt-media', files: { 'out.json': '{"ok":true}', 'shot.png': 'PNGDATA' }, expectedModel: 'consult-vision', expectedTier: 'multimodal-standard', expectedCount: 1, expectedBytes: 7 },
    ] as const;

    for (const tc of cases) {
      const wt = await startWorktree({ repoRoot: repo, slug: tc.slug, initSpec: true });
      fs.mkdirSync(path.join(wt.worktreePath, 'e2e-out'), { recursive: true });
      for (const [name, content] of Object.entries(tc.files)) {
        fs.writeFileSync(path.join(wt.worktreePath, 'e2e-out', name), content);
      }
      let calls = 0;
      let seenModel = '';
      const evalFn = async (req: { model: string }) => {
        calls += 1;
        seenModel = req.model;
        return {
          parsedJson: { verdict: 'PASS', summary: 'ok', checkedScenarios: ['s1'], missingScenarios: [], findings: [] },
          observedModel: req.model,
        };
      };
      const first = await runE2eVerification({
        repoRoot: repo, worktreePath: wt.worktreePath, slug: tc.slug, specContent: '# Spec', config: tieredConfig, evaluatorFn: evalFn,
      });
      expect(calls).toBe(1);
      expect(seenModel).toBe(tc.expectedModel);
      expect(first).toMatchObject({ routingTier: tc.expectedTier, attachedMediaCount: tc.expectedCount, attachedMediaBytes: tc.expectedBytes });

      const reportMd = fs.readFileSync(path.join(repo, getE2eReportRelPath(tc.slug)), 'utf8');
      expect(reportMd).toContain(`- **Routing Tier:** ${tc.expectedTier}`);
      expect(reportMd).toContain(`- **Attached Media:** ${tc.expectedCount} file(s) (${tc.expectedBytes} bytes)`);

      const stored = readE2eResultRecord(repo, tc.slug);
      expect(stored).toMatchObject({ routingTier: tc.expectedTier, attachedMediaCount: tc.expectedCount, attachedMediaBytes: tc.expectedBytes });

      const hit = await runE2eVerification({
        repoRoot: repo, worktreePath: wt.worktreePath, slug: tc.slug, specContent: '# Spec', config: tieredConfig, evaluatorFn: evalFn,
      });
      expect(calls).toBe(1);
      expect(hit.cacheHit).toBe(true);
      expect(hit).toMatchObject({ routingTier: tc.expectedTier, attachedMediaCount: tc.expectedCount, attachedMediaBytes: tc.expectedBytes });
    }
  });

  it('runE2eVerification prioritizes evidenceHint-matching media under maxMediaFiles and maxMediaBytes', async () => {
    const { repo, config } = await createE2eGitRepo({
      evidenceGlobs: ['e2e-out/**'],
      maxMediaFiles: 1,
      maxMediaBytes: 20,
    });
    const wt = await startWorktree({ repoRoot: repo, slug: 'hint-prio', initSpec: true });
    fs.mkdirSync(path.join(wt.worktreePath, 'e2e-out'), { recursive: true });
    fs.writeFileSync(path.join(wt.worktreePath, 'e2e-out', 'a-early.png'), '12345');
    fs.writeFileSync(path.join(wt.worktreePath, 'e2e-out', 'b-log.txt'), 'ok');
    fs.writeFileSync(path.join(wt.worktreePath, 'e2e-out', 'z-hero.png'), '12345');

    let seenEvidence: string[] = [];
    const res = await runE2eVerification({
      repoRoot: repo,
      worktreePath: wt.worktreePath,
      slug: 'hint-prio',
      specContent: '# Hint\n## E2E Scenarios\n- [blocking] `HERO-1` | Hero visible | evidence: `e2e-out/z-hero.png`',
      config,
      evaluatorFn: async (req) => {
        seenEvidence = req.evidenceFiles.map((f) => f.relPath);
        return {
          parsedJson: {
            verdict: 'PASS',
            summary: 'Hero visible',
            checkedScenarios: ['HERO-1'],
            missingScenarios: [],
            findings: [],
            checks: [{ id: 'HERO-1', pass: true, evidencePath: 'evidence/e2e-out/z-hero.png', reason: 'visible' }],
          },
          observedModel: 'gemini-4-carbon-high',
        };
      },
    });

    expect(res.passed).toBe(true);
    expect(seenEvidence).toEqual(['e2e-out/z-hero.png', 'e2e-out/b-log.txt']);
    expect(res.truncatedEvidenceCount).toBe(1);
    expect(res.evidenceFiles.map((f) => f.relPath)).toEqual(['e2e-out/a-early.png', 'e2e-out/b-log.txt', 'e2e-out/z-hero.png']);
    expect(fs.existsSync(path.join(repo, getE2eEvidenceDirRelPath('hint-prio'), 'e2e-out', 'a-early.png'))).toBe(true);
  });

  it.each([
    {
      name: 'without ## E2E section emits non-E2E-spec boundary guidance',
      specContent: '# Spec: Refactor\n\n## Acceptance Criteria\n- Clean helper behavior.',
      expectPresent: [
        'NO dedicated `## E2E` section',
        'Do NOT report Layer 1 unit-test requirements, Layer 2.5 `## Semantic Contracts`, source-code static checks, or files outside `evidenceGlobs`',
        'healthy runtime/UI behavior with no runtime errors, crashes, or regressions',
      ],
      expectAbsent: ['explicit E2E scenarios carefully'],
    },
    {
      name: 'with ## E2E section scopes missingScenarios to explicit Spec E2E scenarios',
      specContent: '# Spec: Dashboard\n\n## E2E Scenarios\n- Verify summary panel renders.',
      expectPresent: [
        'explicit E2E scenarios carefully',
        'strictly from observable staged E2E evidence (not source code or Layer 1 unit-test internals)',
      ],
      expectAbsent: ['NO dedicated `## E2E` section'],
    },
  ])('buildE2eEvalPrompt boundary guidance: $name', ({ specContent, expectPresent, expectAbsent }) => {
    const stage = mkTempDir('crucible-e2e-boundary-');
    const base = { slug: 'b', specContent, evidenceFiles: [], truncatedCount: 0, stagingDir: stage, maxTextBytesPerFile: 1024 };

    const withoutSteps = buildE2eEvalPrompt(base);
    expect(withoutSteps).not.toContain('## Layer 1 Deterministic Verification Summary');
    expect(buildE2eEvalPrompt({ ...base, layer1Steps: [] })).not.toContain('## Layer 1 Deterministic Verification Summary');
    for (const s of expectPresent) expect(withoutSteps).toContain(s);
    for (const s of expectAbsent) expect(withoutSteps).not.toContain(s);

    const longDetail = `line1\n  line2\t${'x'.repeat(300)}`;
    const withSteps = buildE2eEvalPrompt({
      ...base,
      layer1Steps: [
        { step: 'build', passed: true, durationMs: 120, detail: 'tsc ok' },
        { step: 'test', passed: false, durationMs: 450, detail: longDetail },
      ],
    });
    expect(withSteps).toContain('## Layer 1 Deterministic Verification Summary');
    expect(withSteps).toContain('Build, typecheck, and unit tests were already verified by Layer 1');
    expect(withSteps).toContain('- Step `build`: PASS (120ms) — tsc ok');
    const testLine = withSteps.split('\n').find((l) => l.startsWith('- Step `test`: FAIL (450ms) — '));
    expect(testLine).toBeDefined();
    expect(testLine).toContain('line1 line2 x');
    expect(testLine!.endsWith('…')).toBe(true);
    expect(testLine!.length).toBeLessThan(300);
  });

  it('runE2eVerification forwards layer1Steps into prompt and keys eval cache on step pass/fail summary', async () => {
    const { repo, config } = await createE2eGitRepo({ evidenceGlobs: ['e2e-out/**'] });
    const wt = await startWorktree({ repoRoot: repo, slug: 'l1-cache', initSpec: true });
    fs.mkdirSync(path.join(wt.worktreePath, 'e2e-out'), { recursive: true });
    fs.writeFileSync(path.join(wt.worktreePath, 'e2e-out', 'out.json'), '{"ok":true}');

    let calls = 0;
    let lastPrompt = '';
    const evalFn = async (req: { prompt: string }) => {
      calls += 1;
      lastPrompt = req.prompt;
      return {
        parsedJson: { verdict: 'PASS', summary: 'ok', checkedScenarios: ['runtime'], missingScenarios: [], findings: [] },
        observedModel: 'mock-model',
      };
    };

    const specContent = '# Spec: No E2E\n\nUpdate internal helper.';
    const first = await runE2eVerification({
      repoRoot: repo,
      worktreePath: wt.worktreePath,
      slug: 'l1-cache',
      specContent,
      config,
      layer1Steps: [
        { step: 'build', passed: true, durationMs: 100, detail: 'ok v1' },
        { step: 'test', passed: true, durationMs: 200, detail: '5 passed' },
      ],
      evaluatorFn: evalFn,
    });
    expect(calls).toBe(1);
    expect(first.cacheHit).toBe(false);
    expect(lastPrompt).toContain('## Layer 1 Deterministic Verification Summary');
    expect(lastPrompt).toContain('- Step `build`: PASS (100ms) — ok v1');
    expect(lastPrompt).toContain('- Step `test`: PASS (200ms) — 5 passed');
    expect(lastPrompt).toContain('NO dedicated `## E2E` section');

    // Duration/detail changes alone reuse cache entry with the same cacheKey
    const hit = await runE2eVerification({
      repoRoot: repo,
      worktreePath: wt.worktreePath,
      slug: 'l1-cache',
      specContent,
      config,
      layer1Steps: [
        { step: 'build', passed: true, durationMs: 999, detail: 'ok v2 different detail' },
        { step: 'test', passed: true, durationMs: 888, detail: '6 passed' },
      ],
      evaluatorFn: evalFn,
    });
    expect(calls).toBe(1);
    expect(hit.cacheHit).toBe(true);
    expect(hit.cacheKey).toBe(first.cacheKey);

    // Changing step pass/fail invalidates cache
    const miss = await runE2eVerification({
      repoRoot: repo,
      worktreePath: wt.worktreePath,
      slug: 'l1-cache',
      specContent,
      config,
      layer1Steps: [
        { step: 'build', passed: true, durationMs: 100, detail: 'ok v1' },
        { step: 'test', passed: false, durationMs: 200, detail: '1 failed' },
      ],
      evaluatorFn: evalFn,
    });
    expect(calls).toBe(2);
    expect(miss.cacheHit).toBe(false);
    expect(miss.cacheKey).not.toBe(first.cacheKey);
    expect(lastPrompt).toContain('- Step `test`: FAIL (200ms) — 1 failed');
  });

  it.each([
    { name: 'default routine run skips LLM', params: {}, expected: false },
    { name: 'explicit false overrides evaluatorFn', params: { multimodalReview: false, evaluatorFn: async () => ({ parsedJson: {}, observedModel: 'm' }) }, expected: false },
    { name: 'explicit true opts in', params: { multimodalReview: true }, expected: true },
    { name: 'escalatedBlind opts in', params: { escalatedBlind: true }, expected: true },
    { name: 'env=true opts in', params: { env: { CRUCIBLE_E2E_MULTIMODAL: 'true' } }, expected: true },
    { name: 'env=0 disables implicit evaluatorFn', params: { env: { CRUCIBLE_E2E_MULTIMODAL: '0' }, evaluatorFn: async () => ({ parsedJson: {}, observedModel: 'm' }) }, expected: false },
  ])('shouldRunMultimodalE2eReview: $name -> $expected', ({ params, expected }) => {
    expect(shouldRunMultimodalE2eReview(params)).toBe(expected);
  });

  it('archives >6 media files losslessly with provenance before prompt capping and supports promptSelection', async () => {
    const { repo, config } = await createE2eGitRepo({
      evidenceGlobs: ['e2e-out/**'],
      maxMediaFiles: 6,
    });
    const wt = await startWorktree({ repoRoot: repo, slug: 'lossless-arc', initSpec: true });
    const outDir = path.join(wt.worktreePath, 'e2e-out');
    fs.mkdirSync(outDir, { recursive: true });
    for (let i = 1; i <= 8; i += 1) fs.writeFileSync(path.join(outDir, `shot-${i}.png`), `PNG${i}`);
    fs.writeFileSync(path.join(outDir, 'metrics.json'), JSON.stringify({ fps: 60 }));
    fs.writeFileSync(path.join(outDir, 'io-evidence-manifest.json'), JSON.stringify({
      schemaVersion: 'crucible-io-evidence-manifest-v1', generatedAt: '2026-01-01T00:00:00.000Z',
      sourceFiles: ['src/app.ts'], sourceContentHash: 'a'.repeat(64), captureStatus: 'captured',
      cases: [{ caseId: 'c1', intent: 'ok', input: {}, expectedBehavior: 'ok', outputPath: 'shot-1.png', captureStatus: 'captured', observations: { passed: true, assertions: [{ name: 'visible', passed: true }], consoleErrors: [], pageErrors: [], cspErrors: [] } }],
    }));

    const detRes = await runE2eVerification({
      repoRoot: repo, worktreePath: wt.worktreePath, slug: 'lossless-arc', specContent: '# Spec', config,
      metricTargets: [{ key: 'fps', operator: '>=', target: 60 }],
      providerRunners: { agy: async () => { throw new Error('LLM must not run by default'); } },
    });
    expect(detRes).toMatchObject({ passed: true, deterministicStatus: 'pass', multimodalReviewRan: false, truncatedEvidenceCount: 0, attachedMediaCount: 0 });
    expect(detRes.evidenceFiles).toHaveLength(10);
    const arc = readE2eArchiveManifest(repo, 'lossless-arc');
    expect(arc).toMatchObject({ schemaVersion: 'crucible-e2e-archive-v1', totalFiles: 10, mediaFileCount: 8, mediaBytes: 32 });
    expect(arc?.candidateSha).toMatch(/^[0-9a-f]{40}$/);
    expect(detRes.archiveManifestRelPath).toBe(getE2eArchiveManifestRelPath('lossless-arc'));
    for (let i = 1; i <= 8; i += 1) {
      expect(fs.existsSync(path.join(repo, getE2eEvidenceDirRelPath('lossless-arc'), 'e2e-out', `shot-${i}.png`))).toBe(true);
    }

    let seenPromptFiles = 0;
    const mmRes = await runE2eVerification({
      repoRoot: repo, worktreePath: wt.worktreePath, slug: 'lossless-arc', specContent: '# Spec', config,
      multimodalReview: true,
      evaluatorFn: async (req) => {
        seenPromptFiles = req.evidenceFiles.length;
        return { parsedJson: { verdict: 'PASS', summary: 'ok', checkedScenarios: ['c1'], missingScenarios: [], findings: [] }, observedModel: 'mock' };
      },
    });
    expect(mmRes).toMatchObject({ passed: true, multimodalReviewRan: true, truncatedEvidenceCount: 2, attachedMediaCount: 6 });
    expect(seenPromptFiles).toBe(8);
    expect(mmRes.evidenceFiles).toHaveLength(10);

    const mmDispatch = await stageAndDispatchMultimodalEval({
      sourceRoot: repo, files: arc!.files, provider: 'agy', model: 'm', effort: 'high', jsonSchema: {}, timeoutMs: 5000, env: {},
      promptSelection: { maxMediaFiles: 6 },
      buildPrompt: () => 'p',
      providerRunners: { agyReadOnly: async () => ({ parsedJson: { ok: true }, observedModel: 'm' }) },
    });
    expect(mmDispatch.selection?.omittedMediaCount).toBe(2);
    expect(mmDispatch.stagedFiles).toHaveLength(8);
    expect(summarizeEvidenceMedia(arc!.files)).toEqual({ mediaFileCount: 8, mediaBytes: 32 });
  });

  it.each([
    { name: 'passing manifest + metric', manifest: { captureStatus: 'captured', cases: [{ caseId: 'c1', observations: { passed: true, assertions: [{ name: 'ok', passed: true }], consoleErrors: [], pageErrors: [], cspErrors: [] } }] }, metrics: { fps: 60 }, expectedStatus: 'pass' },
    { name: 'failing assertion', manifest: { captureStatus: 'captured', cases: [{ caseId: 'c1', observations: { passed: false, assertions: [{ name: 'layout', passed: false, detail: 'clip' }], consoleErrors: [], pageErrors: [], cspErrors: [] } }] }, metrics: { fps: 60 }, expectedStatus: 'fail' },
    { name: 'metric violation', manifest: { captureStatus: 'captured', cases: [] }, metrics: { fps: 30 }, expectedStatus: 'fail' },
    { name: 'unavailable manifest', manifest: { captureStatus: 'unavailable', captureReason: 'browser-not-found', cases: [] }, metrics: { fps: 60 }, expectedStatus: 'unavailable' },
  ])('deterministic E2E reports $expectedStatus for $name without invoking LLM', async ({ name, manifest, metrics, expectedStatus }) => {
    const slug = `det-${name.replace(/[^a-z0-9]+/gi, '-').toLowerCase()}`;
    const { repo, config } = await createE2eGitRepo({ evidenceGlobs: ['e2e-out/**'] });
    const wt = await startWorktree({ repoRoot: repo, slug, initSpec: true });
    const outDir = path.join(wt.worktreePath, 'e2e-out');
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, 'metrics.json'), JSON.stringify(metrics));
    fs.writeFileSync(path.join(outDir, 'io-evidence-manifest.json'), JSON.stringify({
      schemaVersion: 'crucible-io-evidence-manifest-v1', generatedAt: '2026-01-01T00:00:00.000Z',
      sourceFiles: ['src/app.ts'], sourceContentHash: 'b'.repeat(64), ...manifest,
    }));
    const res = await runE2eVerification({
      repoRoot: repo, worktreePath: wt.worktreePath, slug, specContent: '# Spec', config,
      metricTargets: [{ key: 'fps', operator: '>=', target: 60 }],
      providerRunners: { agy: async () => { throw new Error('must not call LLM'); } },
    });
    expect(res.deterministicStatus).toBe(expectedStatus);
    expect(res.passed).toBe(expectedStatus === 'pass');
    expect(res.multimodalReviewRan).toBe(false);
    if (expectedStatus === 'unavailable') {
      expect(res.blockingFindings[0]?.id).toContain('E2E-CAPTURE-UNAVAILABLE');
      expect(fs.readFileSync(path.join(repo, getE2eReportRelPath(slug)), 'utf8')).toContain('**Status:** UNAVAILABLE');
    }
  });

  it('detects captureStatus=unavailable on non-zero e2e.command without losing diagnostics', async () => {
    const { repo, config } = await createE2eGitRepo({
      command: 'node -e "console.error(\'Dogfood check unavailable [captureStatus=unavailable] (browser-not-found)\'); process.exit(2);"',
      evidenceGlobs: ['e2e-out/**'],
    });
    const wt = await startWorktree({ repoRoot: repo, slug: 'cmd-unavail', initSpec: true });
    const res = await runE2eVerification({
      repoRoot: repo, worktreePath: wt.worktreePath, slug: 'cmd-unavail', specContent: '# Spec', config,
    });
    expect(res).toMatchObject({ passed: false, deterministicStatus: 'unavailable', multimodalReviewRan: false });
    expect(res.blockingFindings[0]?.id).toContain('E2E-CAPTURE-UNAVAILABLE');
    expect(evaluateDeterministicE2eObservations({ repoRoot: repo, archiveRoot: path.join(repo, getE2eEvidenceDirRelPath('cmd-unavail')), evidenceFiles: [] }).status).toBe('pass');
  });

  it('preserves leading stderr when e2e.command stdout exceeds 1200 chars and treats skipped/error/incomplete captureStatus as unavailable', async () => {
    const { repo, config } = await createE2eGitRepo({
      command: 'node -e "console.error(\'ROOT_CAUSE_STDERR_MARKER\'); console.log(\'x\'.repeat(2000)); process.exit(1);"',
      evidenceGlobs: [],
    });
    const wt = await startWorktree({ repoRoot: repo, slug: 'cmd-stderr', initSpec: true });
    const res = await runE2eVerification({
      repoRoot: repo, worktreePath: wt.worktreePath, slug: 'cmd-stderr', specContent: '# Spec', config,
    });
    expect(res.passed).toBe(false);
    const cmdStep = res.steps.find((s) => s.step === 'e2e-command');
    expect(cmdStep?.detail).toContain('ROOT_CAUSE_STDERR_MARKER');

    const archDir = path.join(repo, getE2eEvidenceDirRelPath('cmd-status'));
    fs.mkdirSync(archDir, { recursive: true });
    for (const status of ['skipped', 'error', 'incomplete']) {
      const rel = `${status}.json`;
      fs.writeFileSync(
        path.join(archDir, rel),
        JSON.stringify({ schemaVersion: 'crucible-io-evidence-manifest-v1', captureStatus: status, cases: [] }),
        'utf8',
      );
      const obs = evaluateDeterministicE2eObservations({
        repoRoot: repo,
        archiveRoot: archDir,
        evidenceFiles: [{ relPath: rel, kind: 'text', bytes: 80 }],
      });
      expect(obs.status).toBe('unavailable');
    }
  });
});
