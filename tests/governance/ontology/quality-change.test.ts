import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, expect, it } from 'vitest';
import { ensureChatWorktree } from '../../../src/execution/worktree/chat-worktree.js';
import { runCli } from '../../../src/cli.js';
import { resolveOrCreateActiveBatchForChat } from '../../../src/orchestration/integration/integration-batch.js';
import { OrchestratorInspectionJobManager, runOrchestratorInspection } from '../../../src/orchestration/dispatch/orchestrator-inspector.js';
import { handleMcpJsonRpcRequestAsync, type OrchestratorMcpOptions } from '../../../src/orchestration/dispatch/orchestrator-mcp.js';
import { logicalQualityChanges, qualityChangeAction } from '../../../src/governance/ontology/quality-change.js';
import { withStateDb } from '../../../src/infrastructure/database/state-db.js';
import { runGit } from '../../../src/execution/worktree/git-client.js';
import { collectNewSessionInspections } from '../../../vscode-extension/src/chat/chat-inspections.js';
import { reviewQualityChange } from '../../../vscode-extension/src/quality/quality-change-view.js';
import { cleanupTempDirs, createCachedGitRepoFactory } from '../../helpers/git-repo-fixture.js';
import { createVscodeMock, MockDisposable } from '../../helpers/vscode-test-harness.js';

const factory = createCachedGitRepoFactory({
  prefix: 'crucible-qc-', userName: 'Quality', userEmail: 'test@example.org',
  populate(root) {
    writeFileSync(join(root, '.gitignore'), '.crucible-runtime/\n');
    writeFileSync(join(root, 'crucible.config.json'), '{}\n');
  },
});
let root: string;
beforeEach(async () => { root = await factory.cloneRepo({ linkNodeModules: false }); });
afterEach(() => cleanupTempDirs([root]));
afterAll(() => factory.dispose());
const sessionId = 's-alpha';
const tool = 'coord_propose_quality_change';
const request = '色と輪郭を別々に評価する。';
const edits = [
  { area: 'essential', id: '', find: '', text: '輪郭の合致を確認する。<script>injection()</script>' },
  { area: 'capture', id: 'side', find: '', text: JSON.stringify({ command: 'node capture.cjs --mode clay' }) },
];
function inspect(changes: unknown): OrchestratorMcpOptions['inspectFn'] {
  return input => runOrchestratorInspection({ ...input, runner: async req => {
    expect(req.cwd).toBe(root);
    expect(req.allowMcpTools).toBeUndefined();
    if (input.qualityDraft) expect(req.jsonSchema).toHaveProperty('properties.edits');
    return { observedModel: 'test-inspector', parsedJson: { edits: changes, confidence: 'high', logicalSummary: 'Proposal ready.',
      logicalFindings: [], humanReportMarkdown: 'Draft for ESSENTIAL.md', evidenceRefs: [] } };
  } });
}
async function mcp(name: string, args: object, options: OrchestratorMcpOptions = { sessionId, inspectFn: inspect(edits)! }) {
  const message = await handleMcpJsonRpcRequestAsync(root, { id: 10, method: 'tools/call', params: { name, arguments: args } }, options);
  const result = message?.result as { isError: boolean; content: { text: string }[] };
  const raw = result.content[0]!.text;
  return result.isError ? { error: raw } : JSON.parse(raw);
}
const list = () => qualityChangeAction(root, sessionId, 'list') as { id: string; digest: string; status: string; commit?: string }[];
async function cli(args: string[]) {
  let result = '', error = '';
  const code = await runCli(args, { cwd: root, writeOut: text => result += text, writeErr: text => error += text });
  if (code !== 0) throw Error(error);
  return result;
}

it('requires a bound session and explicit proposal tool, including after polling and restart', async () => {
  expect(await mcp(tool, { request }, { env: {} })).toHaveProperty('error');
  for (const field of [{ sessionId: 's-other' }, { edits }, { approved: true }, { inspectionId: 'other' }]) {
    expect(await mcp(tool, { request, ...field })).toHaveProperty('error');
  }
  await mcp('coord_inspect', { question: request });
  expect(list()).toEqual([]);
  const options = { sessionId, inspectFn: inspect(edits)!, inspectionJobs: new OrchestratorInspectionJobManager() };
  const { inspectionId } = await mcp(tool, { request, waitSeconds: 0 }, options);
  expect(inspectionId).toBeTruthy();
  const answer = await mcp('coord_inspect', { inspectionId }, options);
  const { id, digest } = list()[0]!;
  expect(answer.qualityChangeId).toBe(id);
  expect((await mcp('coord_inspect', { inspectionId }, { sessionId })).qualityChangeId).toBe(id);
  expect(await mcp('coord_inspect', { inspectionId }, { sessionId: 's-other' })).toHaveProperty('error');
  const state = await mcp('coord_get_state', { section: 'alerts' });
  expect(state.qualityChanges).toMatchObject([{ id, status: 'PENDING' }]);
  expect(JSON.stringify([state, answer])).not.toMatch(/ESSENTIAL\.md|capture\.cjs|injection/);
  expect((await mcp('coord_get_state', {}, { sessionId: 's-other' })).qualityChanges).toBeUndefined();
  expect(() => qualityChangeAction(root, 's-other', 'claim', id, digest)).toThrow();
  expect(await mcp('coord_record_human_decision', { requestId: id, approved: true, decisionSummary: 'yes' })).toHaveProperty('error');
  expect(list()[0]?.status).toBe('PENDING');
  expect(existsSync(join(root, 'ESSENTIAL.md'))).toBe(false);
});

it('keeps malformed and empty drafts out of the queue and protects the original file', async () => {
  for (const input of [[], [{ ...edits[1], text: '{"verifyCommands":[]}' }]]) {
    const result = await mcp(tool, { request }, { sessionId, inspectFn: inspect(input)! });
    expect(result.qualityChangeId).toBeUndefined();
    expect(result.inspectionId).toBeTruthy();
  }
  expect(list()).toEqual([]);
  expect(readFileSync(join(root, 'crucible.config.json'), 'utf8')).toBe('{}\n');
});

it('lets the inspector repair an invalid change without giving the Coordinator physical edits', async () => {
  let attempts = 0;
  const result = await mcp(tool, { request }, { sessionId, inspectFn: input =>
    runOrchestratorInspection({ ...input, runner: async req => {
      attempts++;
      if (attempts === 2) expect(req.prompt).toContain('Correct the proposed edits');
      return { observedModel: 'test-inspector', parsedJson: {
        edits: attempts === 1 ? [{ ...edits[0], find: 'missing text' }] : edits,
        confidence: 'high', logicalSummary: 'Done', logicalFindings: ['node capture.cjs'], humanReportMarkdown: 'Draft', evidenceRefs: [],
      } };
    } }) });
  expect(attempts).toBe(2);
  expect(list()).toMatchObject([{ id: result.qualityChangeId, status: 'PENDING' }]);
  expect(JSON.stringify(result)).not.toContain('capture.cjs');
});

it('serializes host claims and refuses stale, forged and rejected plans', async () => {
  await mcp(tool, { request });
  const { id, digest } = list()[0]!;
  const action = (name: string, token?: string) => qualityChangeAction(root, sessionId, name, id, digest, token);
  expect(() => qualityChangeAction(root, sessionId, 'claim', id, 'a'.repeat(64))).toThrow();
  const { claim } = action('claim') as { claim: string };
  for (const name of ['claim', 'reject', 'release', 'finish']) expect(() => action(name)).toThrow();
  expect(() => action('finish', claim)).toThrow();
  expect(action('release', claim)).toEqual({ status: 'PENDING' });
  writeFileSync(join(root, 'ESSENTIAL.md'), 'manual edits');
  expect(() => action('claim')).toThrow(/再申請/);
  expect(action('reject')).toEqual({ status: 'REJECTED' });
  expect(() => action('claim')).toThrow();
  expect(readFileSync(join(root, 'ESSENTIAL.md'), 'utf8')).toBe('manual edits');
});

it('allows proposals while integration is running but defers applying until it finishes', async () => {
  const batch = resolveOrCreateActiveBatchForChat(root, 's-other');
  withStateDb(root, db => db.upsertIntegrationBatch({ ...batch, status: 'INTEGRATION_REVIEWING' }));
  await mcp(tool, { request });
  const { id, digest } = list()[0]!;
  expect(() => qualityChangeAction(root, sessionId, 'claim', id, digest)).toThrow(/統合待ち/);
  expect(list()[0]?.status).toBe('PENDING');
  withStateDb(root, db => db.upsertIntegrationBatch({ ...batch, status: 'PROMOTED' }));
  expect(qualityChangeAction(root, sessionId, 'claim', id, digest)).toHaveProperty('claim');
  withStateDb(root, db => db.upsertProtocolMessage({ ...db.getProtocolMessage(id)!, updatedAt: '2020-01-01T00:00:00.000Z' }));
  expect(list()[0]?.status).toBe('PENDING');
});

function host() {
  const mock = createVscodeMock({ workspaceRoot: root });
  let listener: (msg: unknown) => unknown, dispose: () => unknown, html = '';
  const confirmations: string[] = [];
  let accept = false;
  mock.vscode.window.showWarningMessage = async (message, detail, action) => {
    confirmations.push(message + JSON.stringify(detail));
    return accept && typeof action === 'string' ? action : undefined;
  };
  mock.vscode.window.createWebviewPanel = (_, title) => ({
    title, reveal() {}, dispose() { dispose(); },
    onDidDispose(cb) { dispose = cb; return new MockDisposable(); },
    webview: {
      options: {}, get html() { return html; }, set html(value) { html = value; },
      postMessage: async () => true, onDidReceiveMessage(cb) { listener = cb; return new MockDisposable(); },
    },
  });
  return { mock, confirmations, confirm() { accept = true; }, html: () => html, click: async (action: string) => listener(action) };
}

it('links the actual inspection to a human-only diff, commits exactly once after both confirmations and syncs its chat', async () => {
  const wt = await ensureChatWorktree({ repoRoot: root, sessionId });
  const { qualityChangeId: id } = await mcp(tool, { request });
  const cards = collectNewSessionInspections({ repoRoot: root, sessionId, beforeIds: new Set(), startedAtMs: 0, otherSessionsRunning: true });
  expect(cards[0]?.qualityChangeId).toBe(id);
  const ui = host();
  await reviewQualityChange(ui.mock.vscode, root, sessionId, cli, () => true, { sessionId, id });
  expect(ui.html()).toContain('node capture.cjs');
  expect(ui.html()).not.toContain('<script>injection');
  await ui.click('apply');
  expect(ui.confirmations).toHaveLength(1);
  expect(ui.confirmations[0]).toContain('node capture.cjs --mode clay');
  expect(existsSync(join(root, 'ESSENTIAL.md'))).toBe(false);
  ui.confirm();
  await Promise.all([ui.click('apply'), ui.click('apply')]);
  expect(ui.mock.errorMessages).toEqual([]);
  expect(ui.confirmations).toHaveLength(3);
  const commit = await runGit(root, ['rev-parse', 'HEAD']);
  expect(list()).toMatchObject([{ id, status: 'APPLIED', commit }]);
  expect(await runGit(root, ['rev-list', '--count', 'HEAD'])).toBe('2');
  expect(await runGit(wt.worktreePath, ['rev-parse', 'HEAD'])).toBe(commit);
  expect(readFileSync(join(wt.worktreePath, 'ESSENTIAL.md'), 'utf8')).toContain('輪郭');
  expect(withStateDb(root, db => db.listProtocolMessages({ kind: 'human_decision' }))).toHaveLength(0);
});

it.each(['reject', 'switch'])('does not apply on %s', async scenario => {
  const { qualityChangeId: id } = await mcp(tool, { request });
  const ui = host();
  let bound = true;
  await reviewQualityChange(ui.mock.vscode, root, sessionId, cli, () => bound, { sessionId, id });
  ui.confirm();
  if (scenario === 'switch') bound = false;
  await ui.click(bound ? 'reject' : 'apply');
  expect(logicalQualityChanges(root, sessionId)[0]?.status).toBe(bound ? 'REJECTED' : 'PENDING');
  expect(existsSync(join(root, 'ESSENTIAL.md'))).toBe(false);
});
