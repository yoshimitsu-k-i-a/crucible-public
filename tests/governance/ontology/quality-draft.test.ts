import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { materializeQualityDraft } from '../../../src/governance/ontology/quality-draft.js';
import { resolveOntologyForPaths } from '../../../src/governance/ontology/ontology-catalog.js';
import { cleanupTempDirs } from '../../helpers/git-repo-fixture.js';

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'crucible-quality-')); });
afterEach(() => cleanupTempDirs([root]));
function put(relative: string, content: string | Buffer) {
  const file = join(root, relative);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
}
const goal = { area: 'essential', id: '', find: '', text: 'Keep the approved silhouette.' };
const check = { area: 'rubric', id: 'shape', find: '', text: '- [blocking] `shape.side` | Match the side profile.' };
const domain = '# Ontology: Sculpt\n- **Status:** active\n- **AppliesTo:** model/**\n\n## Invariants\n- [blocking] `topology` | No holes.\n';
const preset = (patch: unknown, id = 'side') => ({ area: 'capture', id, find: '', text: JSON.stringify(patch) });
const config = 'crucible.config.json';

it('drafts scoped quality criteria and a product contract and leaves the original project untouched', () => {
  const criteria = { dir: 'documents/rubrics' };
  put(config, JSON.stringify({ e2e: { enabled: false, criteria } }));
  put('docs/ontology/sculpt.md', domain);
  const { files, commands } = materializeQualityDraft(root, [
    goal, check,
    { area: 'ontology', id: 'sculpt', find: 'model/**', text: 'model/**\n- **Rubrics:** shape.*' },
    { area: 'ontology', id: 'sculpt', find: '', text: '## Public Contracts\n- `body` | Profile is stable.' },
  ]);
  expect(commands).toEqual([]);
  expect(files).toHaveLength(3);
  expect(files.filter(f => f.before === null).map(f => f.path)).toEqual(['ESSENTIAL.md', 'documents/rubrics/shape.md']);
  expect(readFileSync(join(root, 'docs/ontology/sculpt.md'), 'utf8')).toBe(domain);
  expect(existsSync(join(root, 'ESSENTIAL.md'))).toBe(false);
  expect(existsSync(join(root, 'documents'))).toBe(false);
  for (const f of files) put(f.path, f.after);
  const product = resolveOntologyForPaths({ repoRoot: root, paths: ['model/mesh'], rubricConfig: criteria });
  expect(product.checks).toMatchObject([{ id: 'shape.side', blocking: true }]);
  expect(product.invariants).toMatchObject([{ id: 'topology', blocking: true }]);
  expect(product.matchedDocuments[0]?.publicContracts).toMatchObject([{ id: 'body' }]);
});

it('matches exact text once, retains BOM and CRLF, and treats replacement characters literally', () => {
  const before = '\ufeff# Goal\r\nold\r\nold\r\n';
  put('ESSENTIAL.md', before);
  const draft = materializeQualityDraft(root, [{ ...goal, find: 'old\nold', text: '$& $1\nあと' }, goal]);
  expect(draft.files).toEqual([{ path: 'ESSENTIAL.md', before, after: '\ufeff# Goal\r\n$& $1\r\nあと\r\n\r\n' + goal.text + '\r\n' }]);
  for (const find of ['old', 'absent']) expect(() => materializeQualityDraft(root, [{ ...goal, find }])).toThrow(/unique/);
});

it.each(['{}', '{"inspector":{"maxRegisteredAttachments":3}}', '{"inspector":{"capturePresets":[]}}'])(
  'adds a capture preset and exposes the exact future command for confirmation, starting from %s', source => {
    put(config, source);
    const command = 'node capture.cjs --profile "side"';
    const result = materializeQualityDraft(root, [preset({ command })]);
    expect(result.commands).toEqual(['side: ' + command]);
    expect(JSON.parse(result.files[0]!.after).inspector.capturePresets).toEqual([{ id: 'side', command }]);
    expect(readFileSync(join(root, config), 'utf8')).toBe(source);
  });

it('checks actual review targets, keeps unrelated settings intact and discloses unchanged commands', () => {
  const source = '{\r\n  "project" : [ 1, 2 ],\r\n  "inspector": {"capturePresets":[{"id":"side","command":"capture [1]","custom":9}]}\r\n}\r\n';
  put(config, source);
  const review = { changedGlobs: ['model/**'], views: [{ target: 'reference.gif', output: 'side.png' }] };
  const edits = [preset({ review }), preset({ command: 'capture clay' }, 'clay')];
  expect(() => materializeQualityDraft(root, edits)).toThrow(/Missing/);
  put('reference.gif', '<svg></svg>');
  expect(() => materializeQualityDraft(root, edits)).toThrow(/raster/i);
  put('reference.gif', Buffer.from('47494638396101000100800000000000ffffff21f90401000001002c00000000010001000002024401003b', 'hex'));
  const { files, commands } = materializeQualityDraft(root, edits);
  expect(commands).toEqual(['side: capture [1]', 'clay: capture clay']);
  const after = files[0]!.after;
  expect(after).toContain('"project" : [ 1, 2 ],\r\n');
  expect(JSON.parse(after).inspector.capturePresets[0]).toEqual({ id: 'side', command: 'capture [1]', custom: 9, review });
});

it('rejects malformed inputs, Windows aliases, control text and unrelated config changes', () => {
  put(config, '{}');
  const bad = [
    [], Array(25).fill(goal), [{ ...goal, path: 'AGENTS.md' }], [{ ...goal, area: 'other' }], [{ ...goal, text: '\u202eabc' }],
    ...['../x', 'aux', 'bad ', 'C:\\docs', 'lpt1'].map(id => [{ ...check, id }]),
    [preset({ command: 'a\nb' })], [preset({ command: 'ok', label: 'x\u2066y' })], [preset({ command: 'ok', allowMcpTools: [] })],
    [preset({ command: 'ok', review: { changedGlobs: ['**'], views: [{ target: '../asset.png', output: 'a.png' }] } })],
    [preset({ command: 'ok', review: { changedGlobs: ['**'], views: [{ target: 'asset.png', output: 'a.png', extra: true }] } })],
  ];
  for (const edits of bad) expect(() => materializeQualityDraft(root, edits), JSON.stringify(edits)).toThrow();
});

it('rejects changed domain boundaries, compromised technical checks and invalid thresholds', () => {
  put(config, JSON.stringify({ e2e: { enabled: false, criteria: { maxChecksPerDomain: 1 } } }));
  put('docs/ontology/sculpt.md', domain);
  for (const find of ['active', 'model/**', 'No holes.']) {
    expect(() => materializeQualityDraft(root, [{ area: 'ontology', id: 'sculpt', find, text: 'deprecated' }])).toThrow();
  }
  put('docs/rubrics/existing.md', check.text);
  expect(() => materializeQualityDraft(root, [check])).toThrow(/duplicate/);
  expect(() => materializeQualityDraft(root, [{ ...check, text: '- [blocking] broken' }])).toThrow();
  expect(() => materializeQualityDraft(root, [{ ...check, text: '- `a` | Test.\n- `b` | Test.' }])).toThrow(/size/);
});

it('checks cross-domain uniqueness and warns when new criteria will not be used by active domains', () => {
  const edit = { area: 'ontology', id: 'sculpt', find: '', text: '## Product Invariants\n- [blocking] `other.id` | Stable.' };
  expect(() => materializeQualityDraft(root, [edit])).toThrow(/existing/);
  put('docs/ontology/sculpt.md', domain);
  put('docs/ontology/other.md', domain.replace('topology', 'other.id'));
  expect(() => materializeQualityDraft(root, [edit])).toThrow(/Duplicate invariant/);
  expect(() => materializeQualityDraft(root, [{ ...edit, find: 'model/**', text: 'model/**\n- **Rubrics:** unknown.*' }])).toThrow(/reference/);
  expect(materializeQualityDraft(root, [check]).warnings[0]).toContain('shape.side');
});

it('rejects a linked ancestor even when creating a new file, hard links and directory targets', () => {
  mkdirSync(join(root, 'elsewhere'));
  symlinkSync(join(root, 'elsewhere'), join(root, 'docs'), 'junction');
  expect(() => materializeQualityDraft(root, [check])).toThrow(/unlinked/);
  put('elsewhere/original', 'protected');
  linkSync(join(root, 'elsewhere/original'), join(root, 'ESSENTIAL.md'));
  expect(() => materializeQualityDraft(root, [goal])).toThrow(/unlinked/);
  mkdirSync(join(root, config));
  expect(() => materializeQualityDraft(root, [goal])).toThrow(/unlinked/);
});
