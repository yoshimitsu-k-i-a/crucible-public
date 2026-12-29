import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildActivityForest,
  finalizeRunActivities,
  mergeTranscriptSnapshotActivities,
} from '../../../vscode-extension/src/chat/activity-tree.js';
import { parseAgyStreamLine } from '../../../vscode-extension/src/chat/chat-runner.js';
import type { ActivityItem } from '../../../vscode-extension/src/chat/chat-store.js';
import { buildChatWebviewHtml } from '../../../vscode-extension/src/chat/chat-view.js';
import { inspectConversationTranscript } from '../../../vscode-extension/src/chat/transcript-monitor.js';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'crucible-act-tree-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

describe('Collapsible Activity Tree', () => {
  it('builds rooted forests strictly from explicit parentId without inferring from labels, order, or running flags', () => {
    const items: ActivityItem[] = [
      { id: '1:read_file', kind: 'tool', label: 'read_file', detail: 'a.ts', state: 'done' },
      { id: 'subagent:c1', kind: 'tool', label: 'invoke_subagent', detail: 'Researcher', state: 'running' },
      { id: 'op:c1:0', parentId: 'subagent:c1', kind: 'tool', label: 'grep_search', detail: 'foo', state: 'done' },
      { id: 'subagent:c2', parentId: 'subagent:c1', kind: 'tool', label: 'invoke_subagent', detail: 'Nested', state: 'running' },
      { id: 'op:c2:0', parentId: 'subagent:c2', kind: 'tool', label: 'read_file', detail: 'b.ts', state: 'error' },
      // Overlapping running flag + identical label MUST NOT infer parenthood
      { id: '2:read_file', kind: 'tool', label: 'read_file', detail: 'a.ts', state: 'running' },
      // Dangling/unknown parentId remains a root sibling
      { id: 'orphan:1', parentId: 'subagent:missing', kind: 'tool', label: 'run_command', detail: 'ls', state: 'unknown' },
      // Self-parent and 2-node cycle safely degrade to root siblings without dropping items
      { id: 'self:1', parentId: 'self:1', kind: 'tool', label: 'edit_file', state: 'done' },
      { id: 'cyc:a', parentId: 'cyc:b', kind: 'tool', label: 'read_file', detail: 'cycA', state: 'done' },
      { id: 'cyc:b', parentId: 'cyc:a', kind: 'tool', label: 'read_file', detail: 'cycB', state: 'done' },
    ];

    const forest = buildActivityForest(items);
    expect(forest.map((n) => n.item.id)).toEqual(['1:read_file', 'subagent:c1', '2:read_file', 'orphan:1', 'self:1', 'cyc:b']);

    const c1 = forest.find((n) => n.item.id === 'subagent:c1')!;
    expect(c1.depth).toBe(0);
    expect(c1.descendantCount).toBe(3);
    expect(c1.runningDescendants).toBe(1);
    expect(c1.errorDescendants).toBe(1);
    expect(c1.children.map((n) => n.item.id)).toEqual(['op:c1:0', 'subagent:c2']);
    expect(c1.children[1]!.depth).toBe(1);
    expect(c1.children[1]!.children[0]!.item.id).toBe('op:c2:0');
    expect(c1.children[1]!.children[0]!.depth).toBe(2);
    expect(forest.find((n) => n.item.id === 'cyc:b')!.children.map((n) => n.item.id)).toEqual(['cyc:a']);
  });

  it('parses runner error/parent metadata, inspects nested transcript trees with outcomes, and finalizes honestly', () => {
    expect(parseAgyStreamLine(JSON.stringify({
      event: 'step_update',
      step_update: {
        step_index: 4, step_type: 'tool', state: 'ERROR', tool_name: 'run_command',
        parent_conversation_id: 'child-1', conversation_id: 'child-1', args: { CommandLine: 'npm test' },
      },
    }))).toEqual({
      kind: 'tool', stepIndex: 4, state: 'error', toolName: 'run_command', detail: 'npm test', output: '',
      parentConversationId: 'child-1', conversationId: 'child-1',
    });
    expect(parseAgyStreamLine(JSON.stringify({
      event: 'step_update',
      step_update: { step_index: 5, step_type: 'tool', state: 'DONE', tool_name: 'read_file', parent_conversation_id: '../evil', args: { Path: 'a.ts' } },
    }))).toEqual({ kind: 'tool', stepIndex: 5, state: 'done', toolName: 'read_file', detail: 'a.ts', output: '' });

    const root = makeTempDir();
    const brain = path.join(root, 'brain');
    const writeTr = (id: string, rows: Array<Record<string, unknown>>) => {
      const p = path.join(brain, id, '.system_generated', 'logs', 'transcript.jsonl');
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
    };
    const bgLog = path.join(root, 'child-bg.log');
    fs.writeFileSync(bgLog, 'failing test\n', 'utf8');
    const bgLogUri = pathToFileURL(bgLog).href;

    writeTr('grandchild-1', [
      { step_index: 0, type: 'USER_INPUT', created_at: '2026-11-20T01:00:10Z', content: 'inspect' },
      { step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-11-20T01:00:11Z', tool_calls: [{ name: 'read_file', args: { Path: 'specs/x.md' } }] },
      { step_index: 2, type: 'PLANNER_RESPONSE', created_at: '2026-11-20T01:00:12Z', tool_calls: [{ name: 'invoke_subagent', args: { Role: 'Too Deep' } }] },
      { step_index: 3, type: 'GENERIC', created_at: '2026-11-20T01:00:13Z', content: 'Created the following subagent:\n{"conversationId":"too-deep"}' },
    ]);
    writeTr('too-deep', [{ step_index: 0, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'read_file', args: { Path: 'ignored.ts' } }] }]);
    writeTr('child-1', [
      { step_index: 0, type: 'USER_INPUT', created_at: '2026-11-20T01:00:01Z', content: 'work' },
      { step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-11-20T01:00:02Z', tool_calls: [{ name: 'read_file', args: { Path: 'src/a.ts' } }] },
      { step_index: 2, type: 'PLANNER_RESPONSE', created_at: '2026-11-20T01:00:03Z', status: 'ERROR', tool_calls: [{ name: 'grep_search', args: { Query: 'missing' } }] },
      { step_index: 3, type: 'PLANNER_RESPONSE', created_at: '2026-11-20T01:00:04Z', tool_calls: [{ name: 'run_command', args: { CommandLine: 'npm test', toolSummary: 'Run child tests' } }] },
      { step_index: 4, type: 'GENERIC', created_at: '2026-11-20T01:00:05Z', content: `Tool is running as a background task with task id: ct-1\nTask Description: Run child tests\nTask logs are available at: ${bgLogUri}` },
      { step_index: 5, type: 'SYSTEM_MESSAGE', created_at: '2026-11-20T01:00:06Z', content: 'Task id "ct-1" finished with exit code 1' },
      { step_index: 6, type: 'PLANNER_RESPONSE', created_at: '2026-11-20T01:00:07Z', tool_calls: [{ name: 'invoke_subagent', args: { Role: 'Code Inspector' } }] },
      { step_index: 7, type: 'GENERIC', created_at: '2026-11-20T01:00:08Z', content: 'Created the following subagent:\n{"conversationId":"grandchild-1"}' },
    ]);
    writeTr('child-2', [
      { step_index: 0, type: 'USER_INPUT', created_at: '2026-11-20T01:00:20Z', content: 'check' },
      { step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-11-20T01:00:21Z', tool_calls: [{ name: 'edit_file', args: { TargetFile: 'src/b.ts' } }] },
    ]);
    writeTr('parent', [
      { step_index: 0, type: 'USER_INPUT', created_at: '2026-11-20T01:00:00Z', content: 'go' },
      { step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-11-20T01:00:01Z', tool_calls: [{ name: 'invoke_subagent', args: { Role: 'Child One' } }, { name: 'invoke_subagent', args: { Role: 'Child Two' } }] },
      { step_index: 2, type: 'GENERIC', created_at: '2026-11-20T01:00:01Z', content: 'Created the following subagent:\n{"conversationId":"child-1"}' },
      { step_index: 3, type: 'GENERIC', created_at: '2026-11-20T01:00:02Z', content: 'Created the following subagent:\n{"conversationId":"child-2"}' },
      { step_index: 4, type: 'SYSTEM_MESSAGE', created_at: '2026-11-20T01:00:15Z', content: '[Message] sender=child-1 content=done' },
      { step_index: 5, type: 'PLANNER_RESPONSE', created_at: '2026-11-20T01:00:16Z', tool_calls: [{ name: 'run_command', args: { CommandLine: 'watch' } }] },
      { step_index: 6, type: 'GENERIC', created_at: '2026-11-20T01:00:17Z', content: 'Tool is running as a background task with task id: pbg-1\nTask Description: Watch' },
      { step_index: 7, type: 'PLANNER_RESPONSE', created_at: '2026-11-20T01:00:18Z', tool_calls: [{ name: 'manage_task', args: { Action: 'kill', TaskId: 'pbg-1' } }] },
    ]);

    const snap = inspectConversationTranscript({ conversationId: 'parent', brainDirs: [brain] })!;
    const c1 = snap.subagents.find((s) => s.conversationId === 'child-1')!;
    expect(c1).toMatchObject({ active: false, outcome: 'done' });
    expect(c1.operations?.map((o) => [o.toolName, o.state])).toEqual([['read_file', 'done'], ['grep_search', 'error']]);
    expect(c1.backgroundTasks?.[0]).toMatchObject({ taskId: 'ct-1', active: false, outcome: 'error', logUri: bgLogUri });
    expect(c1.subagents?.[0]).toMatchObject({ conversationId: 'grandchild-1', active: false, outcome: 'unknown' });
    expect(c1.subagents?.[0]?.subagents?.[0]?.conversationId).toBe('too-deep');
    expect(c1.subagents?.[0]?.subagents?.[0]?.operations).toBeUndefined();
    expect(snap.backgroundTasks.find((t) => t.taskId === 'pbg-1')).toMatchObject({ active: false, outcome: 'interrupted' });

    const liveActs: ActivityItem[] = [{ id: '1:invoke_subagent', kind: 'tool', label: 'invoke_subagent', detail: 'Child One', state: 'running' }];
    const logLinks: Record<string, string> = {};
    mergeTranscriptSnapshotActivities(liveActs, logLinks, snap, [brain]);
    expect(liveActs.find((a) => a.id === 'subagent:child-1')).toMatchObject({ state: 'done', detail: 'Child One' });
    expect(liveActs.find((a) => a.id === 'subagent:child-2')).toMatchObject({ state: 'running', detail: 'Child Two' });
    expect(liveActs.find((a) => a.id === 'bg:child-1:ct-1')).toMatchObject({ parentId: 'subagent:child-1', state: 'error' });
    expect(liveActs.find((a) => a.id === 'subagent:grandchild-1')).toMatchObject({ parentId: 'subagent:child-1', state: 'unknown' });
    expect(liveActs.find((a) => a.id === 'op:child-2:1:0:edit_file')).toMatchObject({ parentId: 'subagent:child-2', state: 'running' });
    expect(liveActs.find((a) => a.id === 'bg:pbg-1')).toMatchObject({ state: 'interrupted' });
    expect(logLinks['bg:child-1:ct-1']).toBe(bgLogUri);
    expect(logLinks['subagent:grandchild-1']).toBe(path.join(brain, 'grandchild-1', '.system_generated', 'logs', 'transcript.jsonl'));

    const finalizedNormal = finalizeRunActivities(liveActs, logLinks, { cancelled: false, hasError: false });
    expect(finalizedNormal.find((a) => a.id === 'subagent:child-2')?.state).toBe('unknown');
    expect(finalizedNormal.find((a) => a.id === 'op:child-2:1:0:edit_file')?.state).toBe('unknown');
    expect(finalizedNormal.find((a) => a.id === 'bg:child-1:ct-1')?.logLink).toBe(bgLogUri);
    expect(finalizeRunActivities(liveActs, logLinks, { cancelled: true }).find((a) => a.id === 'subagent:child-2')?.state).toBe('interrupted');
  });

  it('embeds single-source buildActivityForest in valid webview script', () => {
    const html = buildChatWebviewHtml('nonce-tree-contract');
    const script = /<script nonce="nonce-tree-contract">([\s\S]*?)<\/script>/.exec(html)?.[1] ?? '';
    expect(script).toBeTruthy();
    expect(() => new Function(script)).not.toThrow();
    expect(script.match(/function buildActivityForest\s*\(/g)).toHaveLength(1);
    expect(script).toContain(buildActivityForest.toString().replace(/^\s*export\s+/, ''));
  });
});
