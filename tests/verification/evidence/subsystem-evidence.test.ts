import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runCli } from '../../../src/cli.js';
import { DEFAULT_CONFIG, loadConfig } from '../../../src/config.js';
import {
  buildSubsystemsBoardSnapshot, computeSubsystemsBoardSignature, formatSubsystemsBoardCli,
  resolveSubsystemDefinitions, SUBSYSTEM_VISUAL_MEDIA_EXTS,
} from '../../../src/verification/evidence/subsystem-evidence.js';
import type { CrucibleConfig, OntologyDocument } from '../../../src/types.js';

const tempDirs: string[] = [];
const GIT_ID = ['-c', 'core.autocrlf=false', '-c', 'user.name=Subsystem Tester', '-c', 'user.email=sub@crucible.local'];

function makeTempDir(prefix = 'crucible-sub-'): string {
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

describe('subsystem config & definition resolution', () => {
  it('parses valid subsystems, preserves DEFAULT_CONFIG key parity when omitted, and rejects invalid entries', () => {
    const dir = makeTempDir();
    writeRepoFile(dir, 'crucible.config.json', JSON.stringify({}));
    const omitted = loadConfig(dir, {});
    expect('subsystems' in omitted).toBe(false);
    expect(Object.keys(omitted)).toEqual(Object.keys(DEFAULT_CONFIG));

    writeRepoFile(dir, 'crucible.config.json', JSON.stringify({
      subsystems: [{
        id: 'render-core',
        label: 'Render Core',
        globs: ['src/render/**'],
        evidenceGlobs: ['shots/*.png'],
        verifyCommand: 'npm test -- tests/render.test.ts',
        ontologyDomains: ['render'],
      }],
    }));
    const valid = loadConfig(dir, {});
    expect(valid.subsystems).toEqual([{
      id: 'render-core',
      label: 'Render Core',
      globs: ['src/render/**'],
      evidenceGlobs: ['shots/*.png'],
      verifyCommand: 'npm test -- tests/render.test.ts',
      ontologyDomains: ['render'],
    }]);

    const badPayloads: unknown[] = [
      { subsystems: 'bad' },
      { subsystems: [{ id: 'Bad Slug', globs: ['src/**'] }] },
      { subsystems: [{ id: 'a', globs: ['src/**'] }, { id: 'a', globs: ['lib/**'] }] },
      { subsystems: [{ id: 'a', globs: [] }] },
      { subsystems: [{ id: 'a', globs: ['../escape/**'] }] },
      { subsystems: [{ id: 'a', globs: ['src/**'], verifyCommand: '  ' }] },
      { subsystems: [{ id: 'a', globs: ['src/**'], ontologyDomains: ['Bad Domain'] }] },
    ];
    for (const bad of badPayloads) {
      writeRepoFile(dir, 'crucible.config.json', JSON.stringify(bad));
      expect(() => loadConfig(dir, {})).toThrow();
    }
  });

  it('resolves configured, ontology, and cost-artifact subsystems with overlap auto-binding', () => {
    const dir = makeTempDir();
    const docs: OntologyDocument[] = [
      {
        id: 'ui-domain', title: 'UI Domain', status: 'active', filePath: 'docs/ontology/ui-domain.md',
        appliesTo: ['src/ui/**'], rubricRefs: [],
        concepts: [], invariants: [], checks: [], metricTargets: [], playbook: [], contentHash: 'h1',
      },
      {
        id: 'orphan-domain', title: 'Orphan Domain', status: 'active', filePath: 'docs/ontology/orphan-domain.md',
        appliesTo: ['src/orphan/**'], rubricRefs: [],
        concepts: [], invariants: [], checks: [], metricTargets: [], playbook: [], contentHash: 'h2',
      },
      {
        id: 'draft-domain', title: 'Draft Domain', status: 'draft', filePath: 'docs/ontology/draft-domain.md',
        appliesTo: ['src/ui/**'], rubricRefs: [],
        concepts: [], invariants: [], checks: [], metricTargets: [], playbook: [], contentHash: 'h3',
      },
    ];

    const cfgWithSubsystems: CrucibleConfig = {
      ...DEFAULT_CONFIG,
      subsystems: [{ id: 'frontend', globs: ['src/ui/**'] }],
    };
    const resolvedExplicit = resolveSubsystemDefinitions(dir, cfgWithSubsystems, docs);
    expect(resolvedExplicit.map((d) => [d.id, d.source])).toEqual([
      ['frontend', 'config'],
      ['orphan-domain', 'ontology'],
    ]);
    expect(resolvedExplicit[0]!.ontologyDomains.map((d) => d.id)).toEqual(['ui-domain']);

    const cfgFallback: CrucibleConfig = {
      ...DEFAULT_CONFIG,
      cost: {
        artifacts: [
          { id: 'ui-domain', label: 'Ignored Label', globs: ['tests/ui/**'] },
          { id: 'runner-art', label: 'Runners', globs: ['src/runners/**'] },
        ],
      },
    };
    const resolvedSynth = resolveSubsystemDefinitions(dir, cfgFallback, docs);
    expect(resolvedSynth.map((d) => [d.id, d.source, d.label])).toEqual([
      ['ui-domain', 'ontology', 'UI Domain'],
      ['orphan-domain', 'ontology', 'Orphan Domain'],
      ['runner-art', 'cost-artifact', 'Runners'],
    ]);
    expect(resolvedSynth[0]!.globs).toEqual(['src/ui/**', 'tests/ui/**']);
  });
});

describe('subsystem freshness, multi-source evidence, media streaming & CLI', () => {
  it('handles non-Git directories fail-safely without throwing', () => {
    const dir = makeTempDir();
    writeRepoFile(dir, 'crucible.config.json', JSON.stringify({
      subsystems: [{ id: 'core', globs: ['src/**'] }],
    }));
    const snap = buildSubsystemsBoardSnapshot(dir);
    expect(snap.headSha).toBeNull();
    expect(snap.headShortSha).toBe('unborn');
    expect(snap.subsystems[0]).toMatchObject({ id: 'core', freshness: 'missing', health: 'missing', fileCount: 0 });
  });

  it('tracks freshness transitions, renames, multi-source evidence, and CLI output', async () => {
    const repo = makeTempDir();
    git(repo, ['init', '-b', 'main']);

    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4, 5, 6, 7, 8]);
    const mp4Bytes = Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32]);

    writeRepoFile(repo, 'crucible.config.json', JSON.stringify({
      subsystems: [
        {
          id: 'auth-core',
          label: 'Auth Core',
          globs: ['src/auth/**'],
          evidenceGlobs: ['artifacts/auth/**'],
          verifyCommand: 'npm test -- tests/auth.test.ts',
        },
        {
          id: 'render-ui',
          label: 'Render UI',
          globs: ['src/ui/**'],
          evidenceGlobs: ['shots/**'],
        },
        {
          id: 'untested-mod',
          globs: ['src/untested/**'],
        },
      ],
    }, null, 2));
    writeRepoFile(repo, 'src/auth/login.ts', 'export const login = () => true;\n');
    writeRepoFile(repo, 'src/ui/view.ts', 'export const view = () => "v1";\n');
    writeRepoFile(repo, 'src/untested/mod.ts', 'export const x = 1;\n');
    writeRepoFile(repo, 'docs/ontology/auth-domain.md', [
      '# Ontology: Auth Domain',
      '- **Status:** active',
      '- **AppliesTo:** src/auth/**',
      '',
      '## Invariants',
      '- [blocking] `AUTH-INV-1` | Always validate session tokens.',
      '',
      '## Quality Checks',
      '- [blocking] `auth-chk-1` | Login succeeds cleanly.',
      '',
    ].join('\n'));
    git(repo, ['-c', 'core.autocrlf=false', 'add', '-A']);
    git(repo, [...GIT_ID, 'commit', '-m', 'initial commit']);
    const head1 = git(repo, ['rev-parse', 'HEAD']);

    // Initially missing evidence for all subsystems
    let snap = buildSubsystemsBoardSnapshot(repo);
    expect(snap.totals).toMatchObject({ totalSubsystems: 3, missingCount: 3, freshCount: 0, staleCount: 0 });

    // Add passing verify receipt at head1 for auth-core + verify governance & evidenceGlobs dirty files don't stale it
    writeRepoFile(repo, 'artifacts/auth/ignore-me.png', pngBytes);
    fs.utimesSync(path.join(repo, 'artifacts/auth/ignore-me.png'), new Date('2026-12-01T09:00:00.000Z'), new Date('2026-12-01T09:00:00.000Z'));
    writeRepoFile(repo, 'overview.md', '# Crucible Overview\n');
    writeRepoFile(repo, '.crucible-runtime/verify-evidence/auth-task.json', JSON.stringify({
      schemaVersion: 'crucible-verify-evidence-v1',
      slug: 'auth-task',
      timestamp: '2026-12-01T10:00:00.000Z',
      commitSha: head1,
      passed: true,
      accepted: true,
      changedFiles: ['src/auth/login.ts'],
      steps: [{ step: 'test', passed: true, durationMs: 50 }],
    }));
    snap = buildSubsystemsBoardSnapshot(repo);
    const authFresh = snap.subsystems.find((s) => s.id === 'auth-core')!;
    expect(authFresh).toMatchObject({
      freshness: 'fresh',
      latestVerdict: 'pass',
      health: 'healthy',
      commitsSinceEvidence: 0,
      dirtyCodeFiles: [],
      invariantCount: 1,
      checkCount: 1,
    });

    // Commit a change to src/auth/login.ts -> auth-core becomes stale (+1c)
    writeRepoFile(repo, 'src/auth/login.ts', 'export const login = () => false;\n');
    git(repo, ['-c', 'core.autocrlf=false', 'add', 'src/auth/login.ts']);
    git(repo, [...GIT_ID, 'commit', '-m', 'update auth login']);
    snap = buildSubsystemsBoardSnapshot(repo);
    expect(snap.subsystems.find((s) => s.id === 'auth-core')).toMatchObject({
      freshness: 'stale',
      commitsSinceEvidence: 1,
      health: 'stale',
    });

    // Workspace evidence for render-ui (older than e2e-result, still in recentEvidence)
    writeRepoFile(repo, 'shots/ws-shot.png', pngBytes);
    fs.utimesSync(path.join(repo, 'shots/ws-shot.png'), new Date('2026-12-02T09:00:00.000Z'), new Date('2026-12-02T09:00:00.000Z'));

    // Add failing E2E result for render-ui via spec target + video
    const sigBefore = computeSubsystemsBoardSignature(repo);
    writeRepoFile(repo, '.crucible-runtime/e2e/ui-task/evidence/clip.mp4', mp4Bytes);
    writeRepoFile(repo, '.crucible-runtime/e2e/ui-task-result.json', JSON.stringify({
      schemaVersion: 'crucible-e2e-result-v1',
      slug: 'ui-task',
      timestamp: new Date(Date.now() + 86_400_000).toISOString(),
      passed: false,
      evidenceFiles: [{ relPath: 'clip.mp4', kind: 'video', bytes: mp4Bytes.length }],
      truncatedEvidenceCount: 0,
      evalOutput: {
        verdict: 'FAIL',
        summary: 'Layout overlap detected',
        checkedScenarios: [],
        missingScenarios: [],
        findings: [{ id: 'F1', severity: 4, category: 'visual-defect', evidencePath: 'clip.mp4', summary: 'Overlap', action: 'Fix CSS' }],
      },
      blockingFindings: [{ id: 'F1', severity: 4, category: 'visual-defect', evidencePath: 'clip.mp4', summary: 'Overlap', action: 'Fix CSS' }],
    }));
    // Link ui-task to src/ui/** via spec
    writeRepoFile(repo, 'specs/ui-task.md', '# UI Task\n\n## Target Scope\n\n- `src/ui/view.ts`\n');
    const sigAfter = computeSubsystemsBoardSignature(repo);
    expect(sigAfter).not.toBe(sigBefore);

    // Git rename (R) in src/untested to verify 2-token porcelain parsing
    git(repo, ['mv', 'src/untested/mod.ts', 'src/untested/mod-renamed.ts']);

    snap = buildSubsystemsBoardSnapshot(repo);
    // Priority sorting: failing (render-ui) -> stale (auth-core) -> missing (untested-mod)
    expect(snap.subsystems.map((s) => [s.id, s.health])).toEqual([
      ['render-ui', 'failing'],
      ['auth-core', 'stale'],
      ['untested-mod', 'missing'],
    ]);
    const untested = snap.subsystems.find((s) => s.id === 'untested-mod')!;
    expect(untested.dirtyCodeFiles).toEqual(['src/untested/mod-renamed.ts', 'src/untested/mod.ts']);

    // Programmatic subsystems formatter & retired CLI guard
    expect(formatSubsystemsBoardCli(snap, { staleOnly: true })).toContain('auth-core');
    expect(formatSubsystemsBoardCli(snap, { staleOnly: true })).not.toContain('untested-mod');
    await expect(runCli(['subsystems', '--stale-only', '--json'], { cwd: repo })).rejects.toThrow(/Unknown command: subsystems/);
    expect(SUBSYSTEM_VISUAL_MEDIA_EXTS.has('.mp4')).toBe(true);
  });
});
