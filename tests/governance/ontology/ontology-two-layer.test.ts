import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  auditOntologyCatalog,
  mapPhysicalPathsToDomains,
  parseOntologyMarkdown,
  projectLogicalOntologyForOrchestrator,
  resolveOntologyForPaths,
  resolvePhysicalScopeForDomains,
} from '../../../src/governance/ontology/ontology-catalog.js';

const tempDirs: string[] = [];

function makeRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crucible-ont-2layer-'));
  tempDirs.push(dir);
  fs.mkdirSync(path.join(dir, 'docs', 'ontology'), { recursive: true });
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('2-layer ontology separation', () => {
  it('parses logical sections separately and projects strictly implementation-blind domain views to O', () => {
    const repo = makeRepo();
    fs.writeFileSync(
      path.join(repo, 'docs', 'ontology', 'billing.md'),
      [
        '# Ontology: Billing',
        '',
        '- **Status:** active',
        '- **AppliesTo:** src/billing/**',
        '- **Rubrics:** none',
        '',
        '## Responsibility',
        '',
        'Aggregate usage totals and keep billing figures consistent across reporting views.',
        '',
        '## Public Contracts',
        '',
        '- `usage-summary` | Provide authoritative usage totals by period and currency.',
        '',
        '## Product Invariants',
        '',
        '- [blocking] `billing.no-negative-total` | Reported totals must never be negative.',
        '',
        '## Concepts',
        '',
        '- `ledger-row` | Single immutable billing entry in sqlite.',
        '',
        '## Invariants',
        '',
        '- [blocking] `billing.sqlite-tx` | Mutations execute inside `runInTransaction`.',
        '',
      ].join('\n'),
      'utf8',
    );

    const parsed = parseOntologyMarkdown(
      'billing',
      'docs/ontology/billing.md',
      fs.readFileSync(path.join(repo, 'docs', 'ontology', 'billing.md'), 'utf8'),
    );
    expect(parsed.errors).toEqual([]);
    expect(parsed.document.responsibility).toContain('Aggregate usage totals');
    expect(parsed.document.publicContracts).toHaveLength(1);
    expect(parsed.document.productInvariants).toHaveLength(1);

    // O projection strips appliesTo, filePath, implementation invariants, concepts, checks, playbook
    const proj = projectLogicalOntologyForOrchestrator({ repoRoot: repo });
    expect(proj.domains).toHaveLength(1);
    const domain = proj.domains[0]!;
    expect(domain.id).toBe('billing');
    expect(domain.publicContracts).toEqual([{ id: 'usage-summary', description: 'Provide authoritative usage totals by period and currency.' }]);
    expect(domain.productInvariants).toEqual([{ id: 'billing.no-negative-total', rule: 'Reported totals must never be negative.', blocking: true }]);
    const rawJson = JSON.stringify(proj);
    expect(rawJson).not.toContain('src/billing');
    expect(rawJson).not.toContain('runInTransaction');
    expect(rawJson).not.toContain('docs/ontology/billing.md');

    // A/Q path resolution still receives BOTH product and implementation invariants
    const resolved = resolveOntologyForPaths({ repoRoot: repo, paths: ['src/billing/calc.ts'] });
    expect(resolved.invariants.map((i) => i.id)).toEqual(['billing.no-negative-total', 'billing.sqlite-tx']);

    // M forward mapping: logical domain -> physical scope globs
    const fwd = resolvePhysicalScopeForDomains({ repoRoot: repo, domainIds: ['billing', 'missing'] });
    expect(fwd.allowedGlobs).toEqual(['src/billing/**']);
    expect(fwd.unknownDomains).toEqual(['missing']);

    // M reverse mapping: physical paths -> logical domains without leaking paths
    const rev = mapPhysicalPathsToDomains({
      repoRoot: repo,
      paths: ['src/billing/calc.ts', 'other/secret.ts', 'crucible.config.json'],
    });
    expect(rev).toEqual({
      domainIds: ['billing'],
      unmappedCount: 2,
      touchesGovernance: true,
    });
    expect(JSON.stringify(rev)).not.toContain('secret.ts');
  });

  it('warns with LOGICAL_LAYER_PATH_LEAK when logical sections contain physical paths or source extensions', () => {
    const repo = makeRepo();
    fs.writeFileSync(
      path.join(repo, 'docs', 'ontology', 'leaky.md'),
      [
        '# Ontology: Leaky',
        '',
        '- **Status:** active',
        '- **AppliesTo:** src/leaky/**',
        '',
        '## Responsibility',
        '',
        'Manage logic inside src/leaky/index.ts.',
        '',
        '## Public Contracts',
        '',
        '- `bad-contract` | Read config.json directly.',
        '',
        '## Product Invariants',
        '',
        '- [blocking] `leaky.bad-inv` | Keep src/leaky/core.ts pure.',
        '',
      ].join('\n'),
      'utf8',
    );
    const audit = auditOntologyCatalog({ repoRoot: repo, repoFiles: ['src/leaky/index.ts'] });
    const leakWarnings = audit.warnings.filter((w) => w.code === 'LOGICAL_LAYER_PATH_LEAK');
    expect(leakWarnings).toHaveLength(3);
  });

  it('keeps the repository own ontology logical layers free of physical path leaks', () => {
    const audit = auditOntologyCatalog({ repoRoot: process.cwd() });
    expect(audit.errors).toEqual([]);
    expect(audit.warnings.filter((w) => w.code === 'LOGICAL_LAYER_PATH_LEAK')).toEqual([]);
  });
});
