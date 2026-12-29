import { runGit } from '../../src/execution/worktree/git-client.js';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runCli } from '../../src/cli.js';
import { withStateDb } from '../../src/infrastructure/database/state-db.js';
import { MAX_OVERVIEW_LINES, renderOverviewMarkdown } from '../../src/infrastructure/database/state-snapshot.js';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

function mkTempDir(prefix = 'crucible-cliviews-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

describe('CLI views, overview, and retired command guards', () => {
  it('crucible diagnose --md emits clean Markdown without ANSI, undefined, or NaN and rejects --json + --md', async () => {
    const root = mkTempDir();
    let out = '';
    const code = await runCli(['diagnose', '--md', '--repo', root], { writeOut: (s) => { out += s; } });
    expect([0, 1]).toContain(code);
    expect(out).toContain('# Crucible Doctor');
    expect(out).not.toMatch(/\x1b\[[0-9;]*[a-zA-Z]/);
    expect(out).not.toContain('undefined');
    expect(out).not.toContain('NaN');

    await expect(runCli(['diagnose', '--json', '--md', '--repo', root])).rejects.toThrow(/Cannot combine --json and --md/);
  });

  it('overview.md renders conditional <= 3-line health alert banner and respects MAX_OVERVIEW_LINES', () => {
    const root = mkTempDir();
    fs.mkdirSync(path.join(root, '.crucible-runtime'), { recursive: true });
    withStateDb(root, (db) => {
      db.setCache('lifecycle_alerts_v1', JSON.stringify({ uncertainClaimCount: 3, summaries: ['a', 'b', 'c'] }));
      db.setCache('test_profile_v1', JSON.stringify({
        mode: 'full',
        selectedFileCount: 10,
        totalFileCount: 10,
        wallDurationMs: 150_000,
        totalFileDurationMs: 200_000,
        files: [{ file: 'tests/a.test.ts', durationMs: 150_000, failed: 2 }],
      }));
    });

    const alertMd = renderOverviewMarkdown(root, { readonly: true });
    const alertLines = alertMd.split(/\r?\n/).filter((l) => l.startsWith('> ⚠'));
    expect(alertLines.length).toBeLessThanOrEqual(3);
    expect(alertLines.join('\n')).toContain('3 uncertain claim(s)');
    expect(alertMd.split(/\r?\n/).length).toBeLessThanOrEqual(MAX_OVERVIEW_LINES);
  });

  it.each([
    [['health-scan'], 'Unknown command: health-scan'],
    [['start', 'x'], 'Unknown command: start'],
    [['pending'], 'Unknown command: pending'],
    [['recheck'], 'Unknown command: recheck'],
    [['ask', 'q'], 'Unknown command: ask'],
    [['debate', 'x'], 'Unknown command: debate'],
    [['discuss', 't'], 'Unknown command: discuss'],
    [['replan', 'x'], 'Unknown command: replan'],
    [['criteria', 'check'], 'Unknown command: criteria'],
    [['summary'], 'Unknown command: summary'],
    [['hotspots'], 'Unknown command: hotspots'],
    [['view', 'hotspots', '--html'], 'Unknown command: view'],
    [['metrics'], 'Unknown command: metrics'],
    [['subsystems'], 'Unknown command: subsystems'],
    [['plan', 'x'], 'Unknown command: plan'],
    [['spec', 'lint', 'x'], 'Unknown command: spec'],
    [['queue', 'plan'], 'Unknown queue subcommand "plan"'],
    [['state'], 'state only supports "rebuild"'],
  ])('rejects retired CLI invocation %j', async (argv, expectedMsg) => {
    await expect(runCli(argv)).rejects.toThrow(expectedMsg);
  });
});

it('routes storage to the selected repo in both human and JSON formats without initializing state', async () => {
  const repo = fs.realpathSync.native(mkTempDir());
  await runGit(repo, ['init', '-b', 'main']);
  const args = ['storage', '--repo', repo];
  let json = '', human = '';
  expect(await runCli([...args, '--json'], { writeOut: s => { json += s; } })).toBe(0);
  expect(JSON.parse(json)).toMatchObject({ root: repo, entries: [], totalBytes: 0, primary: { branch: 'main' } });
  expect(await runCli(args, { writeOut: s => { human += s; } })).toBe(0);
  expect(human).toContain(JSON.stringify(repo));
  expect(fs.existsSync(path.join(repo, '.crucible-runtime'))).toBe(false);
});
