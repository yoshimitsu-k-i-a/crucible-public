import { expect, it, vi } from 'vitest';
import { executePlan, validatePlan, type Plan } from '../../../vscode-extension/src/orchestration/project-broker.js';

const plan: Plan = {
  submit: 'https://api.example.org/v1/tasks', poll: 'https://api.example.org/v1/tasks/{id}',
  body: { images: ['$input0'] }, jobField: 'result', statusField: 'status', success: 'OK',
  failure: ['FAILED'], artifactField: 'files.model', downloadHosts: ['cdn.example.org'], timeoutSeconds: 120,
};
const done = (model = 'https://cdn.example.org/model?signature=example') =>
  Response.json({ status: 'OK', files: { model } });
const inputs = [Buffer.from('input')];

it('submits once, saves job before polling, and isolates credentials from artifact requests', async () => {
  const saved = vi.fn();
  const transport = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ result: 'job-1' }))
    .mockResolvedValueOnce(done()).mockResolvedValueOnce(new Response('model'));
  const artifact = await executePlan(plan, inputs, 'example', saved, undefined, transport);
  expect(artifact.toString()).toBe('model');
  expect(saved).toHaveBeenCalledWith('job-1');
  expect(saved.mock.invocationCallOrder[0]).toBeLessThan(transport.mock.invocationCallOrder[1]!);
  expect(transport.mock.calls.map(([url, init]) => [url, init?.method])).toEqual([
    [plan.submit, 'POST'], ['https://api.example.org/v1/tasks/job-1', 'GET'],
    ['https://cdn.example.org/model?signature=example', 'GET'],
  ]);
  expect(transport.mock.calls[0]![1]?.body).toBe(JSON.stringify({ images: ['data:image/png;base64,aW5wdXQ='] }));
  for (const [, init] of transport.mock.calls) expect(init?.redirect).toBe('error');
  expect(transport.mock.calls[2]![1]?.headers).toBeUndefined();
});

it('resumes without resubmission and fails closed on a non-approved download origin', async () => {
  const transport = vi.fn<typeof fetch>().mockResolvedValueOnce(done('https://cdn.example.org.evil.org/file'));
  await expect(executePlan(plan, [], 'example', vi.fn(), 'job-1', transport)).rejects.toThrow();
  expect(transport).toHaveBeenCalledOnce();
  expect(transport.mock.calls[0]![1]?.method).toBe('GET');
});

it('never retries a submission after ambiguous failure', async () => {
  const transport = vi.fn<typeof fetch>().mockRejectedValueOnce(new Error('network'));
  await expect(executePlan(plan, inputs, 'example', vi.fn(), undefined, transport)).rejects.toThrow();
  expect(transport).toHaveBeenCalledOnce();
});

it.each([{ submit: 'http://api.example.org/job' }, { poll: 'https://evil.org/{id}' },
  { timeoutSeconds: 0 }, { downloadHosts: ['*.example.org'] }, { run: 'command' }])('rejects %j', invalid => {
  expect(() => validatePlan({ ...plan, ...invalid })).toThrow();
});
