import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import {
  collectDomainSubscopes, parseOntologyMarkdown, projectLogicalOntologyForOrchestrator, resolvePhysicalScopeForDomains,
} from '../../../src/governance/ontology/ontology-catalog.js';

const header = '# Engine\n- **AppliesTo:** assets/**\n## Subscopes\n';

it('unions bounded descendants upward, keeps siblings independent and preserves exact revision grants', () => {
  const repoRoot = mkdtempSync(join(tmpdir(), 'ontology-tree-'));
  try {
    mkdirSync(join(repoRoot, 'docs/ontology'), { recursive: true });
    const file = join(repoRoot, 'docs/ontology/engine.md');
    const body = header + [
      '- `talus` | Talus | `assets/rock.png`, `outside/**` | parent: ground',
      '- `world` | World | `assets/sky/**`',
      '- `ground` | Ground | - | parent: world',
      '- `loam` | Loam | `assets/soil/**` | parent: ground',
    ].join('\n');
    writeFileSync(file, body);
    const view = projectLogicalOntologyForOrchestrator({ repoRoot });
    expect(view.domains[0]?.subscopes).toContainEqual({ id: 'ground', description: 'Ground', parentId: 'world' });
    expect(JSON.stringify(view)).not.toContain('assets/');
    const request = { repoRoot, domainIds: ['engine'] };
    const select = (id: string) => resolvePhysicalScopeForDomains({ ...request, subscopeIds: [id] }).allowedGlobs.sort();
    expect(select('talus')).toEqual(['assets/rock.png']);
    const old = select('ground');
    expect(old).toEqual(['assets/rock.png', 'assets/soil/**']);
    expect(select('world')).toEqual(['assets/rock.png', 'assets/sky/**', 'assets/soil/**']);
    writeFileSync(file, body + '\n- `sand` | Sand | assets/sand/** | parent: ground');
    expect(resolvePhysicalScopeForDomains({ ...request, preserveGlobs: old }).allowedGlobs).toEqual(old);
    expect(select('ground')).toContain('assets/sand/**');
  } finally {
    rmSync(repoRoot, { recursive: true, force: true });
  }
});

it.each([
  ['a | A | assets/a/** | parent: missing', 'INVALID_SUBSCOPE_PARENT'],
  ['a | A | assets/a/** | parent: a', 'INVALID_SUBSCOPE_PARENT'],
  ['a | A | assets/a/** | parent: b\n- b | B | - | parent: a', 'INVALID_SUBSCOPE_PARENT'],
  ['a | A | assets/a/** | parent: ../path', 'MALFORMED_SUBSCOPE'],
  ['a | A | -', 'EMPTY_SUBSCOPE_GROUP'],
])('rejects invalid hierarchy %s', (row, code) => {
  const parsed = parseOntologyMarkdown('engine', 'engine.md', header + '- ' + row);
  expect(parsed.errors.map(e => e.code)).toContain(code);
  expect(collectDomainSubscopes(parsed.document)).toEqual([]);
});
