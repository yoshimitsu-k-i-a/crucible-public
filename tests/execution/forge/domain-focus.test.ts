import fs from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, expect, it } from 'vitest';
import { domainWorker } from '../../../src/execution/workers/domain-worker.js';
import { runGit } from '../../../src/execution/worktree/git-client.js';
import { cleanupTempDirs, createForgeTempRepoFactory } from '../../helpers/git-repo-fixture.js';

const dirs: string[] = [];
const factory = createForgeTempRepoFactory();
afterEach(() => cleanupTempDirs(dirs));
afterAll(() => factory.dispose());

const task = '# Grid\n## Target Scope\n- src/**\n- src/Grid.cs\n## Acceptance Criteria\n- 単体テストを追加する。';
const grid = 'src/Grid.cs', test = 'src/GridTests.cs', large = 'src/Other.cs';
async function fixture() {
  const { repo } = await factory.createTempGitRepo(dirs);
  fs.writeFileSync(path.join(repo, large), '// unrelated\n'.repeat(20000));
  fs.writeFileSync(path.join(repo, test), '// tests');
  await runGit(repo, ['add', 'src']);
  return {repo, request: {worktreePath: repo, prompt: '', model: 'test', effort: 'low', timeoutMs: 10000}};
}

it.each([true, false])('reselects missing test files once before implementation (corrected=%s)', async corrected => {
  const {repo, request} = await fixture();
  let selects = 0;
  const worker = domainWorker(repo, task, 'grid', async r => {
    const input = JSON.parse(r.prompt.split('\n').at(-1)!);
    expect(r.prompt).not.toContain('// unrelated');
    if (input.candidates) {
      expect(input.required).toEqual([grid]);
      return { observedModel: 'test', parsedJson: { files: ++selects > 1 && corrected ? [test] : [grid] } };
    }
    expect(input.writable).toEqual([grid, test]);
    return { observedModel: 'test', parsedJson: { memory: '', edits: [{ path: grid, content: '// grid' }] } };
  })!;
  const turn = worker.turn(request, 'run');
  if (corrected) await expect(turn).resolves.toMatchObject({ filesTouched: [grid] });
  else await expect(turn).rejects.toThrow('omitted required unit tests');
  expect(selects).toBe(2);
  expect(fs.existsSync(path.join(repo, grid))).toBe(corrected);
});

it.each([true, false])('pages only necessary oversized files (explicit=%s)', async explicit => {
  const {repo, request} = await fixture();
  const spec = task.replace(grid, explicit ? large : grid).replace('単体テストを追加する。', 'Run tests.');
  let calls = 0;
  const worker = domainWorker(repo, spec, 'terrain', async r => {
    const input = JSON.parse(r.prompt.split('\n').at(-1)!);
    if (++calls === 1) {
      expect(input.candidates).toBeDefined();
      return { observedModel: 'test', parsedJson: { files: [large] } };
    }
    expect(input.catalog.map((f: {path: string}) => f.path)).toEqual(explicit ? [large] : [grid, large]);
    return { observedModel: 'test', parsedJson: { receipt: input.receipt, action: 'BLOCKED', rationale: 'missing data', memory: '', edits: [], read: [] } };
  })!;
  await expect(worker.turn(request, 'run')).resolves.toMatchObject({ outcome: 'BLOCKED' });
  expect(calls).toBe(2);
});
