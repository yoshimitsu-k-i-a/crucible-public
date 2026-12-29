import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { materializeScopePlan } from '../../../src/governance/scope/scope-plan.js';

let root: string;
const path = 'docs/ontology/ui.md';
const original = '# UI\r\n- **Status:** active\r\n- **AppliesTo:** ui/**\r\n\r\n## Subscopes\r\n- `icons` | Icons | `ui/icons/**`\r\n';
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'scope-plan-'));
  mkdirSync(join(root, 'docs/ontology'), { recursive: true });
  mkdirSync(join(root, 'ui'));
  writeFileSync(join(root, path), original);
  writeFileSync(join(root, 'docs/ontology/api.md'), '- **Status:** active\n- **AppliesTo:** api.ts\n');
  for (const file of ['api.ts', 'ui/logo.png', 'icons.ts', '.env', 'AGENTS.md']) writeFileSync(join(root, file), '');
  for (const args of [['init', '-q'], ['add', '-f', '.']]) execFileSync('git', args, { cwd: root, windowsHide: true });
  writeFileSync(join(root, 'new.ts'), '');
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

it('only adds missing paths to each boundary, preserving CRLF and the working file', () => {
  const result = materializeScopePlan(root, 'ui', 'icons', ['icons.ts', 'ui/logo.png', 'icons.ts']);
  expect(result).toEqual({ path, before: original, after: original.replace('ui/**', 'ui/**, icons.ts')
    .replace('`ui/icons/**`', '`ui/icons/**`, `icons.ts`, `ui/logo.png`') });
  expect(readFileSync(join(root, path), 'utf8')).toBe(original);
});

it('expands a domain alone without modifying subscopes', () => {
  expect(materializeScopePlan(root, 'ui', '', ['icons.ts']).after).toBe(original.replace('ui/**', 'ui/**, icons.ts'));
});

it('preserves frontmatter lists', () => {
  const before = '---\nstatus: active\nappliesTo:\n  - ui/**\n---\n# UI';
  writeFileSync(join(root, path), before);
  expect(materializeScopePlan(root, 'ui', '', ['icons.ts']).after).toBe(before.replace('  - ui', '  - icons.ts\n  - ui'));
});

it('rejects unsafe, conflicting, untracked, unknown and ineffective requests', () => {
  for (const file of ['../x', 'x/**', 'api.ts', '.env', 'AGENTS.md', 'ui/logo.png', 'new.ts', path, 'ui']) {
    expect(() => materializeScopePlan(root, 'ui', '', [file]), file).toThrow();
  }
  expect(() => materializeScopePlan(root, 'ui', 'unknown', ['icons.ts'])).toThrow(/subscope/);
});

it('preserves the hierarchy when adding a file to a child', () => {
  const before = original.trimEnd() + ' | parent: design\r\n- `design` | Design | -\r\n';
  writeFileSync(join(root, path), before);
  expect(materializeScopePlan(root, 'ui', 'icons', ['ui/logo.png']).after)
    .toBe(before.replace('`ui/icons/**`', '`ui/icons/**`, `ui/logo.png`'));
});
