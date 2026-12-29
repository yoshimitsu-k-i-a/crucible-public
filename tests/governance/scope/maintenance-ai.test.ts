import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { DEFAULT_CONFIG } from '../../../src/config.js';
import { assistMaintenance, reviewMaintenance, type MaintenanceAiInput } from '../../../src/governance/scope/maintenance-ai.js';
import type { RunnerRequest } from '../../../src/types.js';
import { resolveSelection } from '../../../src/governance/scope/maintenance-selection.js';
import { maintenanceCapacity } from '../../../src/governance/scope/maintenance-context.js';
import { editMaintenanceText } from '../../../src/governance/scope/maintenance-edit.js';
import { cleanupTempDirs, createCachedGitRepoFactory } from '../../helpers/git-repo-fixture.js';

const path = 'rules/fish.md', next = 'new/fish.md';
const fixture = createCachedGitRepoFactory({
  prefix: 'maintenance-ai-', userName: 'Test', userEmail: 'test@example.test',
  populate(root) {
    mkdirSync(join(root, 'rules'));
    writeFileSync(join(root, path), 'BASELINE_POLICY');
    writeFileSync(join(root, 'ESSENTIAL.md'), 'ORIGINAL_INTENT');
    writeFileSync(join(root, 'other.txt'), 'PRIVATE_DATA');
  },
});
let input: MaintenanceAiInput;
beforeAll(async () => {
  const directory = await fixture.cloneRepo({ linkNodeModules: false });
  writeFileSync(join(directory, path), 'PROPOSED_POLICY');
  const inspector = { provider: 'codex', model: 'editor', effort: 'medium' } as const;
  input = {
    config: { ...DEFAULT_CONFIG, rules: { dir: 'rules' }, models: { inspector } },
    directory, ontologyDir: 'rules', paths: [path, next], purpose: 'SPLIT_FISH', diff: 'DIFF_DATA', message: 'USER_REQUEST', history: ['PRIVATE_HISTORY'],
  };
});
afterAll(() => {
  if (input) cleanupTempDirs([input.directory]);
  fixture.dispose();
});

function fake(parsedJson: unknown, toolCallCount = 0) {
  const run = vi.fn(async (_: RunnerRequest) => ({ observedModel: null, parsedJson, toolCallCount, conversationId: 'never-resume' }));
  return { agy: run, codex: run, claude: run };
}

it('sends only selected excerpts and rejects read-only edits', async () => {
  const paths = ['code.mjs', 'info.md', 'other.txt', 'settings.json'];
  const code = 'const hidden = 0;\r\nexport function run({\r\n flag\r\n}) {\r\n return flag;\r\n}\r\nconst hidden2 = 0;';
  writeFileSync(join(input.directory, paths[0]!), code);
  writeFileSync(join(input.directory, paths[1]!), '# Topic\nREFERENCE\n# Other\nSECRET');
  writeFileSync(join(input.directory, paths[3]!), '{"items":[{"name":"x","values":["yes"],"secret":"SECRET"}]}');
  const select = (raw: unknown) => resolveSelection(input.directory, paths, raw);
  const selection = select([['edit', 'run,4-5'], ['read', 'section:Topic'], null, ['read', '/items/name=x/values']]);
  expect(selection[0]?.excerpts).toMatchObject([{ from: 2, to: 6 }]);
  const runners = fake({ summary: 'ok', edits: [] });
  const request = { ...input, paths, selection, changedPaths: paths };
  await assistMaintenance(request, runners);
  const prompt = runners.codex.mock.calls[0]![0].prompt;
  for (const text of ['return flag', 'REFERENCE', 'yes']) expect(prompt).toContain(text);
  for (const text of ['hidden', 'SECRET', 'PRIVATE_DATA']) expect(prompt).not.toContain(text);
  for (const path of paths.slice(1)) {
    await expect(assistMaintenance(request, fake({ summary: 'bad', edits: [{ path, find: 'x', text: 'y' }] }))).rejects.toThrow();
  }
  const section = selection[1]!.section!;
  const edit = { path: 'info.md', selector: 'section:Topic', find: 'REFERENCE', text: '~~~' };
  const changed = editMaintenanceText('# Topic\nREFERENCE\n# Other\nSECRET', edit, undefined, section);
  expect(() => editMaintenanceText(changed, { ...edit, find: 'SECRET' }, undefined, section)).toThrow('範囲');
  for (const bad of [[], [null, null, null, null], ...['0', '5-3', 'missing', '1-90'].map(v => [['edit', v], null, null, null])]) {
    expect(() => select(bad)).toThrow();
  }
});

it('tracks sequential replacements across disjoint ranges and rejects crossing boundaries', () => {
  const spans = [{ start: 0, end: 2 }, { start: 6, end: 8 }];
  const update = (source: string, find: string) => editMaintenanceText(source, { path, find, text: 'longer' }, spans);
  const first = update('abGAP!cd', 'ab');
  expect(() => update(first, 'rGAP')).toThrow();
  expect(update(first, 'cd')).toBe('longerGAP!longer');
});

it('measures the escaped prompt including selected ranges, complete history entries and exact limits', async () => {
  const selection = resolveSelection(input.directory, input.paths, [['edit', '1'], null]);
  const draft = { ...input, selection, changedPaths: input.paths, message: '魚 "☃"\r\n\\',
    history: ['古'.repeat(5000), '新しい依頼'], config: { ...input.config, maxBundleBytes: 3000 } };
  const plan = maintenanceCapacity(draft);
  expect(plan).toMatchObject({ included: 1, available: 2, files: [{ path, ranges: ['1-1'] }] });
  expect(Object.values(plan.parts).reduce((sum, n) => sum + n, 0)).toBe(plan.totalBytes);
  expect(plan.parts.message).toBe(Buffer.byteLength(JSON.stringify(draft.message)));
  const runner = fake({ summary: 'ok', edits: [] });
  await assistMaintenance(draft, runner);
  expect(Buffer.byteLength(runner.codex.mock.calls[0]![0].prompt)).toBe(plan.totalBytes);
  const exact = { ...draft, config: { ...draft.config, maxBundleBytes: plan.requiredBytes } };
  expect(maintenanceCapacity(exact)).toMatchObject({ totalBytes: plan.requiredBytes, included: 0 });
  await assistMaintenance(exact, runner);
  const over = { ...draft, config: { ...draft.config, maxBundleBytes: plan.requiredBytes - 1 } };
  expect(maintenanceCapacity(over).requiredBytes).toBe(plan.requiredBytes);
  await expect(assistMaintenance(over, runner)).rejects.toThrow('必須入力');
  expect(runner.codex).toHaveBeenCalledTimes(2);
});

it('proposes edits without writes and reviews independently using the original policy and the actual proposal', async () => {
  const draft = { summary: '提案', edits: [{ path, find: 'PROPOSED_POLICY', text: 'FISH' }, { path: next, find: '', text: 'new' }] };
  const runners = fake(draft);
  expect(await assistMaintenance(input, runners)).toEqual(draft);
  expect(readFileSync(join(input.directory, path), 'utf8')).toBe('PROPOSED_POLICY');
  expect(existsSync(join(input.directory, next))).toBe(false);
  const review = { approved: false, summary: '検証条件が不足しています。' };
  const reviewer = fake(review);
  expect(await reviewMaintenance({ ...input, evidence: 'VERIFICATION_RESULT' }, reviewer)).toEqual(review);
  const editor = runners.codex.mock.calls[0]![0], audit = reviewer.agy.mock.calls[0]![0];
  expect(editor.model).toBe('editor');
  expect(audit.model).toBe(DEFAULT_CONFIG.evaluators[0]!.model);
  expect(audit.prompt).toContain('VERIFICATION_RESULT');
  for (const req of [editor, audit]) {
    for (const evidence of ['BASELINE_POLICY', 'ORIGINAL_INTENT', 'PROPOSED_POLICY', input.purpose, input.diff, path, next]) {
      expect(req.prompt).toContain(evidence);
    }
    expect(req.prompt).not.toContain('PRIVATE_DATA');
    expect(req.resumeConversationId).toBeUndefined();
    expect(req.stagingDir).toBeUndefined();
  }
  for (const privateMessage of [input.message, ...input.history]) {
    expect(editor.prompt).toContain(privateMessage);
    expect(audit.prompt).not.toContain(privateMessage);
  }
});

it('keeps complete recent messages within the byte budget without losing mandatory evidence or changing history', async () => {
  const runner = fake({ summary: '確認', edits: [] });
  const history = ['old_' + '古'.repeat(1200), '最新の依頼', '回答 "ok"'];
  const request = { ...input, history, config: { ...input.config, maxBundleBytes: 2400 } };
  await assistMaintenance(request, runner);
  const prompt = runner.codex.mock.calls[0]![0].prompt;
  expect(Buffer.byteLength(prompt)).toBeLessThanOrEqual(2400);
  expect(JSON.parse(prompt.split('\n').at(-1)!)).toMatchObject({
    history: ['最新の依頼', '回答 "ok"'], instruction: input.message, diff: input.diff, approvedPaths: input.paths,
  });
  expect(history).toHaveLength(3);
  for (const value of ['BASELINE_POLICY','ORIGINAL_INTENT','PROPOSED_POLICY']) expect(prompt).toContain(value);
  await expect(assistMaintenance({ ...request, message: '大'.repeat(900) }, runner)).rejects.toThrow('必須入力');
  await expect(reviewMaintenance({ ...request, evidence: '大'.repeat(900) }, runner)).rejects.toThrow('必須入力');
  expect(runner.codex).toHaveBeenCalledTimes(1);
});

it('shares complete new files with the diff only when bytes match and the prompt needs space', async () => {
  const added = 'large.txt';
  const line = '魚'.repeat(900);
  writeFileSync(join(input.directory, added), line + '\n');
  const diff = `--- /dev/null\n+++ b/${added}\n@@ -0,0 +1 @@\n+${line}`;
  const request = { ...input, paths: [added], diff, evidence: 'PASS', config: { ...input.config, maxBundleBytes: 5000 } };
  for (const review of [false, true]) {
    const runner = fake(review ? { approved: false, summary: 'review' } : { edits: [], summary: 'draft' });
    const ask = review ? reviewMaintenance : assistMaintenance;
    await ask(request, runner);
    const prompt = runner.codex.mock.calls[0]![0].prompt;
    expect(Buffer.byteLength(prompt)).toBeLessThanOrEqual(5000);
    expect(JSON.parse(prompt.split('\n').at(-1)!)).toMatchObject({
      diff, files: [{ path: added, contentInDiff: true }],
      ...(review ? { verification: 'PASS' } : { instruction: input.message }),
    });
    await expect(ask({ ...request, diff: diff + 'x' }, runner)).rejects.toThrow('必須入力');
    expect(runner.codex).toHaveBeenCalledTimes(1);
  }
});

it('allows discussion but rejects a whole batch containing an unapproved path or a command', async () => {
  const reply = { summary: '確認のみ', edits: [] };
  expect(await assistMaintenance(input, fake(reply))).toEqual(reply);
  const edit = { path, find: '', text: 'test' };
  for (const bad of [{ ...edit, path: 'other.txt' }, { ...edit, path: '../' + path }, { ...edit, command: 'run' }, { ...edit, text: '\u202E' }]) {
    await expect(assistMaintenance(input, fake({ ...reply, edits: [edit, bad] }))).rejects.toThrow();
  }
});

it('requires an explicit complete tool-free verdict from the configured reviewer', async () => {
  const ok = { approved: true, summary: '確認済み' };
  expect(await reviewMaintenance(input, fake(ok))).toEqual(ok);
  for (const bad of [fake(null), fake({ ...ok, approved: 'true' }), fake({ ...ok, summary: '' }), fake({ ...ok, edits: [] }), fake(ok, 1)]) {
    await expect(reviewMaintenance(input, bad)).rejects.toThrow();
  }
  const offline = fake(ok);
  offline.agy.mockRejectedValueOnce(Error('offline'));
  await expect(reviewMaintenance(input, offline)).rejects.toThrow('offline');
});

it('fails before invoking the model on link traversal, missing changes or a context overflow', async () => {
  const runner = fake({ approved: true, summary: '確認済み' });
  symlinkSync(join(input.directory, 'rules'), join(input.directory, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
  for (const change of [{ paths: ['link/missing.txt'] }, { paths: ['../other.txt'] }, { diff: '' },
    { config: { ...input.config, maxBundleBytes: 64 } }]) {
    await expect(reviewMaintenance({ ...input, ...change }, runner)).rejects.toThrow();
  }
  expect(runner.agy).not.toHaveBeenCalled();
});

it('passes the structured selector through the model boundary and keeps retry instructions in the mandatory prompt', async () => {
  const edit = { path, selector: 'AppliesTo', find: '', text: 'assets/world/fauna/**' };
  const runners = fake({ summary: '追加', edits: [edit] });
  const retryReason = 'Previous batch failed';
  const reply = await assistMaintenance({ ...input, retryReason }, runners);
  expect(reply.edits).toEqual([edit]);
  expect(runners.codex.mock.calls[0]![0].prompt).toContain(retryReason);
  await expect(assistMaintenance(input, fake({ summary: 'invalid', edits: [{ ...edit, selector: 123 }] }))).rejects.toThrow();
});

it('fits a large snapshot without repeating the patch and keeps independent review evidence intact', async () => {
  const main = 'large.mjs', test = 'large.test.mjs';
  const content = 'x'.repeat(100000);
  writeFileSync(join(input.directory, main), content);
  writeFileSync(join(input.directory, test), 'test candidate');
  const diff = 'old line\n+' + 'x'.repeat(45000) + '\n+test candidate';
  const paths = [main, test];
  const request = { ...input, paths, changedPaths: paths, diff,
    config: { ...input.config, maxBundleBytes: 144000, context: { complexMaxPromptTokens: 48000 } } };
  const editor = fake({ summary: 'ok', edits: [] });
  await assistMaintenance({ ...request, retryReason: 'unique match' }, editor);
  const prompt = editor.codex.mock.calls[0]![0].prompt;
  expect(Buffer.byteLength(prompt)).toBeLessThanOrEqual(144000);
  expect(JSON.parse(prompt.split('\n').at(-1)!)).toMatchObject({
    changedPaths: paths, previousBatchRejected: 'unique match',
    files: [{ path: main, content }, { path: test, content: 'test candidate' }],
  });
  expect(prompt).not.toContain('old line');
  const reviewer = fake({ approved: false, summary: 'review' });
  const evidence = '検証合格 test / 追加検証合格 extra';
  await reviewMaintenance({ ...request, evidence }, reviewer);
  const audit = reviewer.agy.mock.calls[0]![0].prompt;
  expect(Buffer.byteLength(audit)).toBeLessThanOrEqual(144000);
  expect(JSON.parse(audit.split('\n').at(-1)!)).toMatchObject({ diff, verification: evidence });
  expect(audit).not.toContain(input.message);
  await expect(reviewMaintenance({ ...request, evidence: '魚'.repeat(50000) }, reviewer)).rejects.toThrow('必須入力');
  expect(reviewer.agy).toHaveBeenCalledTimes(1);
});
