import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { globToRegExp, loadConfig } from '../../../src/config.js';
import { runCli } from '../../../src/cli.js';
import { inspectScope, trackedScopeFiles } from '../../../src/governance/scope/scope-inspection.js';
import { loadOntologyCatalog, parseOntologyMarkdown, scaffoldOntologyMarkdown } from '../../../src/governance/ontology/ontology-catalog.js';

const domain = (appliesTo: string[]) => parseOntologyMarkdown('engine', 'engine.md',
  scaffoldOntologyMarkdown({ id: 'engine', appliesTo })).document;

it('suggests disjoint folders without expanding literal grants or duplicating existing subscopes', () => {
  const paths = Array.from({ length: 10 }, (_, i) => 'assets/rock/' + i + '.png');
  const doc = domain(['engine/**', ...paths]);
  doc.subscopes = [{ id: 'fish', description: 'fish', globs: ['engine/fish/**'] }];
  const report = inspectScope(doc, [...paths, 'assets/rock/private.png', 'engine/fish/a', 'engine/main.ts',
    'engine/map/a', 'engine/map/detail/b', 'engine/bad|name.ts']);
  expect(report.warnings).toEqual(['multiple-roots', 'many-literal-paths']);
  expect(report.skipped).toBe(1);
  expect(report.candidates.flatMap(c => c.globs).sort()).toEqual([...paths, 'engine/main.ts', 'engine/map/**']);
  const parsed = parseOntologyMarkdown('engine', 'engine.md', '## Subscopes\n' + report.candidates.map(c => c.markdown).join('\n'));
  expect(parsed.document.subscopes?.flatMap(s => s.globs).sort()).toEqual([...paths, 'engine/main.ts', 'engine/map/**']);
});

it('inspects only tracked regular files and leaves the index and workspace untouched', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'scope-suggest-'));
  const git = (...args: string[]) => execFileSync('git', args, { cwd, windowsHide: true, encoding: 'utf8' });
  try {
    git('init', '-q');
    mkdirSync(join(cwd, 'docs/ontology'), { recursive: true });
    mkdirSync(join(cwd, 'engine/fish'), { recursive: true });
    writeFileSync(join(cwd, 'docs/ontology/engine.md'), scaffoldOntologyMarkdown({ id: 'engine', appliesTo: ['engine/**'] }));
    writeFileSync(join(cwd, 'engine/fish/a'), 'a');
    git('add', '.');
    writeFileSync(join(cwd, 'engine/ignored'), 'b');
    const before = git('status', '--short');
    let out = '';
    expect(await runCli(['rules', 'suggest', 'engine', '--json'], { cwd, writeOut: s => { out += s; } })).toBe(0);
    expect(JSON.parse(out)).toMatchObject([{ domain: 'engine', matched: 1, candidates: [{ globs: ['engine/fish/**'] }] }]);
    expect(git('status', '--short')).toBe(before);
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});

it('keeps untracked but reserved child folders out of wildcard suggestions', () => {
  const doc = domain(['engine/**']);
  doc.subscopes = [{ id: 'draft', description: 'reserved', globs: ['engine/map/draft/**'] }];
  expect(inspectScope(doc, ['engine/map/a']).candidates[0]?.globs).toEqual(['engine/map/a']);
});

it('ignores full-domain aliases and equivalent tracked matches but preserves narrow children', () => {
  const doc = domain(['engine/**']);
  doc.subscopes = [
    { id: 'world', description: 'world', globs: ['engine/**'] },
    { id: 'fish', parentId: 'world', description: 'fish', globs: ['engine/fish/**'] },
  ];
  const systems = [{ id: 'typescript', globs: ['engine/**/*.ts'] }];
  const report = inspectScope(doc, ['engine/fish/a.ts', 'engine/map/b.ts'], systems);
  expect(report.fullDomain).toEqual([{ id: 'world', basis: 'grants' }, { id: 'typescript', basis: 'tracked-files' }]);
  expect(report.uncovered).toBe(1);
  expect(report.candidates.flatMap(c => c.globs)).toEqual(['engine/map/**']);
  expect(inspectScope(doc, [], systems).fullDomain).toEqual([{ id: 'world', basis: 'grants' }]);
});

it('distinguishes static sharing among leaves from intentional ancestor aggregation', () => {
  const doc = domain(['engine/**']);
  doc.subscopes = [
    { id: 'group', description: 'group', globs: [] },
    { id: 'left', description: 'left', parentId: 'group', globs: ['engine/left', 'engine/shared'] },
    { id: 'right', description: 'right', parentId: 'group', globs: ['engine/right', 'engine/shared'] },
  ];
  const report = inspectScope(doc, ['engine/left', 'engine/right', 'engine/shared']);
  expect(report.warnings).toEqual(['overlapping-leaves']);
  expect(report.uncovered).toBe(0);
  expect(report.overlaps).toEqual([{ id: 'left', matched: 2, shared: 1 }, { id: 'right', matched: 2, shared: 1 }]);
});

it('assigns each Crucible module and test to one leaf with matching subsystem grants', () => {
  const repoRoot = join(import.meta.dirname, '../../..');
  const systems = loadConfig(repoRoot).subsystems ?? [];
  const docs = loadOntologyCatalog({ repoRoot }).filter(d => d.status === 'active');
  const leaves = docs.flatMap(doc => (doc.subscopes ?? []).filter(s => !doc.subscopes?.some(c => c.parentId === s.id)));
  expect(leaves.length).toBeGreaterThan(0);
  const owners = leaves.map(leaf => {
    expect(systems.find(s => s.id === leaf.id)?.globs, leaf.id).toEqual(leaf.globs);
    return { id: leaf.id, patterns: leaf.globs.map(globToRegExp) };
  });
  const files = trackedScopeFiles(repoRoot).filter(f => /^(?:src|scripts|tests|vscode-extension)\//.test(f));
  expect(files.length).toBeGreaterThan(0);
  for (const f of files) {
    expect(owners.filter(o => o.patterns.some(p => p.test(f))).map(o => o.id), f).toHaveLength(1);
    expect(docs.filter(d => d.appliesTo.some(g => globToRegExp(g).test(f))), f).toHaveLength(1);
  }
  for (const doc of docs) {
    const report = inspectScope(doc, files, systems);
    expect(report.uncovered).toBe(0);
    expect(report.fullDomain).toEqual([]);
    expect(report.overlaps).toEqual([]);
  }
});
