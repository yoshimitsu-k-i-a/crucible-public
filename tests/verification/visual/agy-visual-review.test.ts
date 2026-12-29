import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { invokeAgyRunner } from '../../../src/execution/runners/agy-runner.js';
import { VisualEvaluationUnavailableError, withTempDir } from '../../../src/execution/runners/process-runner.js';
import { reviewAuditSchema } from '../../../src/verification/visual/review-schema.js';

const target = { step_index: 1, state: 'DONE', tool_name: 'read_file', args: { Path: 'target.png' } };
const candidate = { step_index: 2, state: 'DONE', tool_name: 'read_file', args: { Path: 'candidate.png' } };

// Local process double emits the same model verdict in every run. Only the read evidence changes.
function run(steps: object[], strict = true) {
  return withTempDir('crucible-agy-images-', async stagingDir => {
    const visualAttachments = ['target.png', 'candidate.png'].map((file, i) => {
      const stagedPath = join(stagingDir, file);
      writeFileSync(stagedPath, 'fixture');
      return { attachmentId: file, order: i + 1, mediaType: 'image/png', sizeBytes: 7, sha256: '', stagedPath, stagedRelPath: file };
    });
    const stream = [
      ...steps.map(step => ({ event: 'step_update', step_update: { step_type: 'tool', ...step } })),
      { event: 'result', result: { structured_output: { recommendation: 'APPROVE' } } },
    ].map(event => JSON.stringify(event)).join('\n');
    const spawnImpl = (() => spawn(process.execPath, ['-e', 'process.stdin.resume(); process.stdout.write(process.argv[1]);', stream],
      { cwd: stagingDir, windowsHide: true })) as unknown as typeof spawn;
    return invokeAgyRunner({
      model: 'fixture', effort: 'low', prompt: 'Compare images.', timeoutMs: 5000,
      jsonSchema: reviewAuditSchema(strict ? 1 : 0), stagingDir, visualAttachments,
    }, { executablePath: process.execPath, spawnImpl });
  });
}

it('accepts completed staged reads including split tool events with JSON parameters', async () => {
  const reads = [
    target,
    { step_index: 2, state: 'RUNNING', tool_info: { tool_name: 'read_file', parameters: JSON.stringify({ Path: './candidate.png', toolSummary: 'Inspect' }) } },
    { step_index: 2, state: 'COMPLETED' },
  ];
  await expect(run(reads)).resolves.toMatchObject({ parsedJson: { recommendation: 'APPROVE' } });
  await expect(run([], false)).resolves.toMatchObject({ parsedJson: { recommendation: 'APPROVE' } });
});

it.each<[string, object[]]>([
  ['no tools', []],
  ['finish alone', [{ state: 'DONE', tool_name: 'finish' }]],
  ['duplicate reads', [target, { ...target, step_index: 2 }]],
  ['a different file with the same basename', [target, { ...candidate, args: { Path: '../candidate.png' } }]],
  ['an incomplete read', [target, { ...candidate, state: 'RUNNING' }]],
  ['a failed read', [target, { ...candidate, tool_info: { is_error: true } }]],
])('reports unavailable for strict visual review with %s', async (_, reads) => {
  await expect(run(reads)).rejects.toBeInstanceOf(VisualEvaluationUnavailableError);
});
