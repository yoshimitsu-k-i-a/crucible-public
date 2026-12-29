import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_HANDOFF_MAX_CHARS,
  extractPreviousHandoffPlan,
  extractSemanticHandoff,
  formatForgeHandoffMarkdown,
  MAX_TRANSCRIPT_READ_BYTES,
} from '../../../src/execution/forge/forge-handoff.js';
import { cleanupTempDirs } from '../../helpers/git-repo-fixture.js';

const tempDirs: string[] = [];
afterEach(() => cleanupTempDirs(tempDirs));

function writeAgyLog(brainDir: string, convId: string, fileName: 'transcript_full.jsonl' | 'transcript.jsonl', rows: unknown[]): string {
  const filePath = path.join(brainDir, convId, '.system_generated', 'logs', fileName);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const body = rows.map((r) => (typeof r === 'string' ? r : JSON.stringify(r))).join('\n') + '\n';
  fs.writeFileSync(filePath, body, 'utf8');
  return filePath;
}

describe('forge-handoff semantic extraction and formatting', () => {
  it('exports expected budget constants and handles invalid/missing inputs safely', () => {
    expect(DEFAULT_HANDOFF_MAX_CHARS).toBe(8_000);
    expect(MAX_TRANSCRIPT_READ_BYTES).toBe(16 * 1024 * 1024);

    for (const bad of [
      { provider: 'agy' as const, conversationId: '../escape', brainDirs: [] },
      { provider: 'agy' as const, conversationId: 'missing-conv', brainDirs: [os.tmpdir()] },
      { provider: 'codex' as const, stdout: '{bad json\n' },
      { provider: 'claude' as const, stdout: '' },
    ]) {
      const res = extractSemanticHandoff(bad);
      expect(res.plan).toBeUndefined();
      expect(res.steps).toBeUndefined();
    }
  });

  it('extracts agy transcript_full.jsonl over transcript.jsonl, suppresses thinking/errors when plan exists, and falls back cleanly', () => {
    const brainDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crucible-handoff-agy-'));
    tempDirs.push(brainDir);

    writeAgyLog(brainDir, 'conv-1', 'transcript.jsonl', [
      { step_index: 0, type: 'PLANNER_RESPONSE', content: 'from transcript.jsonl' },
    ]);
    const fullPath = writeAgyLog(brainDir, 'conv-1', 'transcript_full.jsonl', [
      {
        step_index: 0,
        type: 'PLANNER_RESPONSE',
        thinking: 'should be suppressed once exit_plan_mode exists',
        status: 'ERROR',
        tool_calls: [
          { name: 'run_command', args: JSON.stringify({ CommandLine: 'npm test' }), error: 'failed earlier' },
          {
            name: 'exit_plan_mode',
            args: { plan: JSON.stringify('## Plan\n1. Create src/run-handoff.ts\n2. Wire src/run.ts') },
          },
          {
            name: 'update_steps',
            args: JSON.stringify({
              steps: JSON.stringify([
                { title: 'Create module', status: 'done' },
                { title: 'Wire forge', status: 'in_progress' },
              ]),
            }),
          },
        ],
      },
      { step_index: 1, type: 'PLANNER_RESPONSE', content: 'Completed step 1; wiring step 2.' },
    ]);

    const fullRes = extractSemanticHandoff({ provider: 'agy', conversationId: 'conv-1', brainDirs: [brainDir] });
    expect(fullRes.source).toBe('transcript_full');
    expect(fullRes.sourcePath).toBe(fullPath);
    expect(fullRes.plan).toContain('Create src/run-handoff.ts');
    expect(fullRes.steps).toEqual(['- [done] Create module', '- [in_progress] Wire forge']);
    expect(fullRes.latestResponse).toBe('Completed step 1; wiring step 2.');
    expect(fullRes.thinkingExcerpts).toBeUndefined();
    expect(fullRes.errorTools).toBeUndefined();

    writeAgyLog(brainDir, 'conv-2', 'transcript.jsonl', [
      { step_index: 0, type: 'PLANNER_RESPONSE', content: 'Fallback response from transcript.jsonl' },
    ]);
    const trRes = extractSemanticHandoff({ provider: 'agy', conversationId: 'conv-2', brainDirs: [brainDir] });
    expect(trRes.source).toBe('transcript');
    expect(trRes.latestResponse).toBe('Fallback response from transcript.jsonl');

    const stdoutRes = extractSemanticHandoff({
      provider: 'agy',
      conversationId: 'conv-missing',
      brainDirs: [brainDir],
      stdout: [
        JSON.stringify({
          event: 'step_update',
          step_update: { step_type: 'tool', tool_name: 'exit_plan_mode', args: { plan: 'Plan from stdout' } },
        }),
        JSON.stringify({ event: 'result', result: { response: 'Partial stdout answer' } }),
      ].join('\n'),
    });
    expect(stdoutRes.source).toBe('stdout');
    expect(stdoutRes.plan).toBe('Plan from stdout');
    expect(stdoutRes.latestResponse).toBe('Partial stdout answer');
  });

  it('extracts agy thinking tail excerpts and up to 5 error tools only when no plan exists, and tail-reads oversized files', () => {
    const brainDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crucible-handoff-noplan-'));
    tempDirs.push(brainDir);

    const rows: unknown[] = [];
    for (let i = 1; i <= 7; i += 1) {
      rows.push({
        step_index: i,
        type: 'PLANNER_RESPONSE',
        thinking: `THOUGHT_${i}_START ${'a'.repeat(900)} THOUGHT_${i}_TAIL`,
        status: 'ERROR',
        tool_calls: [{ name: 'run_command', args: { CommandLine: `cmd-${i}` }, error: `err-${i}` }],
      });
    }
    writeAgyLog(brainDir, 'conv-noplan', 'transcript_full.jsonl', rows);

    const noPlan = extractSemanticHandoff({ provider: 'agy', conversationId: 'conv-noplan', brainDirs: [brainDir] });
    expect(noPlan.plan).toBeUndefined();
    expect(noPlan.thinkingExcerpts).toHaveLength(3);
    expect(noPlan.thinkingExcerpts!.join('\n').length).toBeLessThanOrEqual(1_800);
    expect(noPlan.thinkingExcerpts!.join('\n')).toContain('THOUGHT_7_TAIL');
    expect(noPlan.thinkingExcerpts!.join('\n')).not.toContain('THOUGHT_1_TAIL');
    expect(noPlan.errorTools).toHaveLength(5);
    expect(noPlan.errorTools!.join('\n').length).toBeLessThanOrEqual(800);
    expect(noPlan.errorTools![0]).toContain('cmd-3');
    expect(noPlan.errorTools![4]).toContain('cmd-7');

    // Oversized transcript tail-read drops truncated head line and still extracts tail plan
    const filler: unknown[] = Array.from({ length: 40 }, (_, i) => ({
      step_index: i,
      type: 'PLANNER_RESPONSE',
      content: `filler-${i} ${'x'.repeat(200)}`,
    }));
    filler.push({
      step_index: 41,
      type: 'PLANNER_RESPONSE',
      tool_calls: [{ name: 'exit_plan_mode', args: { plan: 'Tail Plan Survives' } }],
    });
    writeAgyLog(brainDir, 'conv-big', 'transcript_full.jsonl', filler);

    const tailed = extractSemanticHandoff({
      provider: 'agy',
      conversationId: 'conv-big',
      brainDirs: [brainDir],
      maxTranscriptBytes: 1_024,
    });
    expect(tailed.plan).toBe('Tail Plan Survives');
  });

  it('extracts semantic context from codex and claude NDJSON stdout', () => {
    const codexStdout = [
      JSON.stringify({ type: 'item.completed', item: { type: 'reasoning', text: 'Inspecting failing module' } }),
      JSON.stringify({ type: 'item.completed', item: { type: 'command_execution', command: 'npx vitest run', exit_code: 1, aggregated_output: 'AssertionError' } }),
      JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', phase: 'commentary', text: 'Need to fix edge case' } }),
    ].join('\n');
    const codexRes = extractSemanticHandoff({ provider: 'codex', stdout: codexStdout });
    expect(codexRes.source).toBe('stdout');
    expect(codexRes.latestResponse).toBe('Need to fix edge case');
    expect(codexRes.thinkingExcerpts).toEqual(['Inspecting failing module']);
    expect(codexRes.errorTools?.[0]).toContain('npx vitest run (exit 1)');

    const claudeStdout = [
      JSON.stringify({
        type: 'assistant',
        message: {
          content: [
            { type: 'tool_use', id: 't1', name: 'ExitPlanMode', input: { plan: '## Claude Plan\nStep A' } },
            { type: 'tool_use', id: 't2', name: 'TodoWrite', input: { todos: [{ content: 'Do A', status: 'completed' }, { activeForm: 'Doing B', status: 'in_progress' }] } },
            { type: 'tool_use', id: 't3', name: 'Bash', input: { command: 'npm test' } },
            { type: 'text', text: 'Working on Step B now.' },
          ],
        },
      }),
      JSON.stringify({
        type: 'user',
        message: { content: [{ type: 'tool_result', tool_use_id: 't3', is_error: true, content: [{ text: 'Command failed (exit 2)' }] }] },
      }),
    ].join('\n');
    const claudeRes = extractSemanticHandoff({ provider: 'claude', stdout: claudeStdout });
    expect(claudeRes.source).toBe('stdout');
    expect(claudeRes.plan).toBe('## Claude Plan\nStep A');
    expect(claudeRes.steps).toEqual(['- [completed] Do A', '- [in_progress] Doing B']);
    expect(claudeRes.latestResponse).toBe('Working on Step B now.');
    expect(claudeRes.errorTools).toEqual(['Bash: Command failed (exit 2)']);
  });

  it('extracts prior plans cleanly across carry-over annotations and formats bounded handoff markdown', () => {
    const mdWithPlan = [
      '# Forge Handoff: demo',
      '',
      '## Latest Plan',
      '*(carried over from previous checkpoint)*',
      '',
      '## Substep',
      '- Edit `src/a.ts`',
      '',
      '## Diff Summary',
      '- (none)',
    ].join('\n');
    expect(extractPreviousHandoffPlan(mdWithPlan)).toBe('## Substep\n- Edit `src/a.ts`');
    expect(extractPreviousHandoffPlan('# Forge Handoff: demo\n\n## Diff Summary\n- (none)\n')).toBeNull();

    const carriedMd = formatForgeHandoffMarkdown({
      slug: 'demo',
      timestamp: '2026-12-17T00:00:00.000Z',
      exitReason: 'timeout',
      durationMs: 1200,
      resumeCount: 1,
      headSha: 'abc1234',
      dirtyFilesCount: 0,
      semantic: {
        source: 'transcript',
        thinkingExcerpts: ['Tail thought'],
        errorTools: ['edit_file: failed'],
      },
      previousPlan: '1. Prior step',
    });
    expect(carriedMd).toContain('- **Dirty Files:** 0');
    expect(carriedMd).toContain('- **Semantic Source:** transcript');
    expect(carriedMd).toContain('## Latest Plan\n*(carried over from previous checkpoint)*\n\n1. Prior step');
    expect(carriedMd).toContain('## Recent Thinking & Errors');

    const truncated = formatForgeHandoffMarkdown({
      slug: 'big',
      timestamp: '2026-12-17T00:00:00.000Z',
      exitReason: 'crash',
      durationMs: 500,
      resumeCount: 0,
      headSha: 'def5678',
      dirtyFilesCount: 2,
      diffStat: 'z'.repeat(10_000),
      maxChars: DEFAULT_HANDOFF_MAX_CHARS,
    });
    expect(truncated.length).toBeLessThanOrEqual(DEFAULT_HANDOFF_MAX_CHARS);
    expect(truncated).toContain('...(truncated)');
  });
});
