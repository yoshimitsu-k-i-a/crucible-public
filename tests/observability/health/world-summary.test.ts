import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { runCli } from '../../../src/cli.js';
import { issueOrReviseWorkOrder } from '../../../src/governance/protocol/protocol-ledger.js';
import { getStateDbPath, withStateDb } from '../../../src/infrastructure/database/state-db.js';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function workspace(dir = 'docs/ontology') {
  const root = mkdtempSync(join(tmpdir(), 'world-summary-'));
  roots.push(root);
  mkdirSync(join(root, dir), { recursive: true });
  const domain = (id: string, text: string) => writeFileSync(join(root, dir, id + '.md'),
    '# Ontology: ' + id + '\n- **AppliesTo:** src/private/**\n' + text);
  const state = async (...args: string[]) => {
    let output = '';
    const code = await runCli(['proto', 'state', ...args], { cwd: root, env: {}, writeOut: s => { output += s; } });
    expect(code).toBe(0);
    return output.trim();
  };
  return { root, domain, state };
}

it('reports missing intent and logical fields without initializing state or exposing implementation rules', async () => {
  const { root, domain, state } = workspace('policies');
  writeFileSync(join(root, 'crucible.config.json'), JSON.stringify({ rules: { dir: 'policies' } }));
  domain('lighting', '## Invariants\n- [blocking] `internal` | Never emit this implementation rule.');
  domain('hidden', '- **Status:** draft');
  const text = await state('--summary');
  expect(text).toMatch(/ESSENTIAL.*missing/);
  expect(text).toMatch(/lighting.*responsibility missing.*public contracts=0.*product invariants=0/);
  expect(text).not.toMatch(/hidden|internal|src\/private|implementation rule/);
  expect(existsSync(getStateDbPath(root))).toBe(false);
});

it('prioritizes current session intent and excludes mixed ownership, bodies and implementation details', async () => {
  const { root, domain, state } = workspace();
  writeFileSync(join(root, 'ESSENTIAL.md'), '# Product\n\nStudy the fish in motion.\n\nPrivate notes.');
  domain('motion', [
    '## Responsibility', 'Show a graceful turn. See simulation/Fish.cs and `inspectPose()`.',
    '## Public Contracts', '- `pose` | Preserve the contour across views.',
    '## Product Invariants', '- [blocking] `connected` | Fins stay attached.',
    '- [advisory] `extra` | token=hidden-value',
  ].join('\n'));
  for (const sessionId of ['s-a', 's-b']) issueOrReviseWorkOrder(root, {
    id: 'task-' + sessionId, sessionId, title: 'Private title', purpose: 'Private purpose',
    acceptanceCriteria: ['Private check'], domainIds: ['motion'],
  });
  withStateDb(root, db => {
    for (const [label, targets] of Object.entries({ Graceful: ['task-s-a'], Other: ['task-s-b'], Mixed: ['task-s-a', 'task-s-b'], Orphan: ['missing'] })) {
      db.insertProductRuling({
        id: label, authorityTier: 'tier2_orchestrator', triggerKind: 'manual', triggerId: null,
        affectedWorkOrders: targets, decisionSummary: label + ' decision', criteriaUpdates: [label + ' criterion'],
        rationale: 'Private rationale', humanDecisionRef: null, createdAt: new Date().toISOString(),
      });
    }
  });
  for (let i = 0; i < 30; i++) domain('background-' + i, '## Responsibility\n' + 'Long text '.repeat(200));
  const text = await state('--summary', '--session', 's-a');
  expect(text.length).toBeLessThanOrEqual(4000);
  for (const phrase of ['coord_get_state', 'Study the fish', 'graceful turn', 'Preserve the contour', 'Fins stay attached',
    'Graceful decision', 'Graceful criterion', 'activeOrders=2']) expect(text).toContain(phrase);
  expect(text).not.toMatch(/Other|Mixed|Orphan|Private|hidden-value|simulation|Fish\.cs|inspectPose|task-s-/);
  expect(await state('--summary')).not.toContain('Graceful decision');
  expect(await state()).toMatch(/^Protocol State: domains=31 .*workOrders=2/);
  expect(JSON.parse(await state('--summary', '--json')).logicalDomains).toHaveLength(31);
});
