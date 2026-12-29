import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, expect, it } from 'vitest';
import { runForgeTask } from '../../../src/execution/forge/forge.js';
import { scoutContextSpec } from '../../../src/execution/forge/forge-scout.js';
import { runGit } from '../../../src/execution/worktree/git-client.js';
import { issueOrReviseWorkOrder } from '../../../src/governance/protocol/protocol-ledger.js';
import { evaluateSpecWriteGuard } from '../../../src/governance/write-guard/write-guard.js';
import { cleanupTempDirs, createForgeTempRepoFactory } from '../../helpers/git-repo-fixture.js';

const dirs: string[] = [];
const factory = createForgeTempRepoFactory();
afterEach(() => cleanupTempDirs(dirs));
afterAll(() => factory.dispose());

it('preserves explicit focus and falls back for incomplete or unsafe Scout edits', () => {
  const edit = { path: 'src/a.ts', action: 'edit', reason: 'Arithmetic', focus: 'foo' } as const;
  const explicit = '## Context Focus\n- `src/a.ts` | 1-3';
  expect(scoutContextSpec(explicit, [edit])).toBe(explicit);
  expect(scoutContextSpec('spec', [{ ...edit, action: 'create' }])).toBe('spec');
  for (const change of [{ focus: '' }, { focus: 'foo\n## Scope' }, { path: '../a.ts' }]) {
    expect(scoutContextSpec('spec', [edit, { ...edit, ...change }])).toBe('spec');
  }
});

it.each(['scout', 'adaptive'])('uses %s focus only in the generated WorkOrder pack and preserves grants', async mode => {
  const { repo, config } = await factory.createTempGitRepo(dirs);
  mkdirSync(join(repo, 'docs/ontology'), { recursive: true });
  writeFileSync(join(repo, 'docs/ontology/math.md'), [
    '# Ontology: Math', '- **Status:** active', '- **AppliesTo:** src/**',
    '## Responsibility', 'Compute squares.',
  ].join('\n'));
  const source = 'export function squareInput(x: number) { return x; }\n' +
    'void 0;\n'.repeat(500) + 'export const unrelatedTail = 123;\n';
  writeFileSync(join(repo, 'src/a.ts'), source);
  writeFileSync(join(repo, 'src/a.test.ts'), 'it("square", () => expect(squareInput(2)).toBe(4));');
  await runGit(repo, ['add', 'src/a.ts', 'src/a.test.ts', 'docs/ontology/math.md']);
  await runGit(repo, ['commit', '-m', 'add math domain and function']);

  const { specPath, workOrder } = issueOrReviseWorkOrder(repo, {
    id: 'square-input', title: 'Square input', purpose: 'Compute squares.',
    acceptanceCriteria: ['Returns the square of the number.'], domainIds: ['math'],
  });
  const original = readFileSync(join(repo, specPath), 'utf8');
  let prompt = '';
  const result = await runForgeTask({
    repoRoot: repo, slug: workOrder.id, env: {},
    config: { ...config, run: { ...config.run, scout: { enabled: true, adaptive: true } } },
    ...(mode === 'adaptive' ? {} : {
      scoutFn: async () => ({
        parsedJson: {
          summary: 'Change the arithmetic.',
          targetFiles: [{ path: 'src/a.ts', action: 'edit', reason: 'Arithmetic', focus: 'squareInput' }],
          conventions: [], implementationPlan: ['Square the argument.'], testPlan: [], risks: [],
        },
        observedModel: 'gemini-4-neon-medium',
      }),
    }),
    surgeonFn: async req => {
      prompt = req.prompt;
      writeFileSync(join(req.worktreePath, 'src/a.ts'), source.replace('return x;', 'return x * x;'));
      return { summary: 'Squared input.', filesTouched: ['src/a.ts'], conversationId: null };
    },
  });
  expect(result.contextPack?.includedFiles).toBe(mode === 'adaptive' ? 2 : 1);
  if (mode === 'adaptive') expect(result.contextPack?.ordinaryPromptTokens).toBeGreaterThan(result.contextPack!.promptTokens);
  expect(result.contextPack?.focusApplied).toBe(true);
  expect(prompt).toContain('export function squareInput(x: number) { return x; }');
  expect(prompt).not.toContain('unrelatedTail');
  expect(prompt).not.toContain('export const SEED');
  expect(prompt).toContain('src/**');
  for (const root of [repo, result.worktreePath]) {
    expect(readFileSync(join(root, specPath), 'utf8')).toBe(original);
  }
  expect(evaluateSpecWriteGuard({ specMarkdown: original, changedFiles: ['src/seed.ts'] }).passed).toBe(true);
  expect(evaluateSpecWriteGuard({ specMarkdown: original, changedFiles: ['other.ts'] }).passed).toBe(false);
}, 30000);
