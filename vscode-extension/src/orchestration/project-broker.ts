import { setTimeout as sleep } from 'node:timers/promises';

export interface Plan {
  submit: string;
  body: Record<string, unknown>;
  jobField: string;
  poll: string;
  statusField: string;
  success: string;
  failure: string[];
  artifactField: string;
  downloadHosts: string[];
  timeoutSeconds: number;
}

const MiB = 1024 * 1024;
const host = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const field = /^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*$/;
const job = /^[A-Za-z0-9_-]{1,256}$/;
const invalid = () => new Error('Invalid project worker configuration.');

function endpoint(url: string) {
  if (!/^https:\/\/[a-z0-9.-]+\/[A-Za-z0-9_./~-]*$/.test(url)) throw invalid();
  const parsed = new URL(url);
  if (!host.test(parsed.hostname) || parsed.href !== url) throw invalid();
  return parsed.origin;
}

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

export function validatePlan(value: unknown): Plan {
  if (!object(value)) throw invalid();
  const p = structuredClone(value) as unknown as Plan;
  if (Object.keys(p).length !== 10 || !object(p.body) ||
      typeof p.submit !== 'string' || typeof p.poll !== 'string' ||
      p.poll.split('{id}').length !== 2 || !p.poll.includes('/{id}') ||
      endpoint(p.submit) !== endpoint(p.poll.replace('{id}', 'job')) ||
      ![p.jobField, p.statusField, p.artifactField].every(f => typeof f === 'string' && field.test(f)) ||
      !Array.isArray(p.downloadHosts) || !p.downloadHosts.length ||
      !p.downloadHosts.every(h => typeof h === 'string' && host.test(h)) ||
      !Array.isArray(p.failure) || !p.failure.length || p.failure.includes(p.success) ||
      ![p.success, ...p.failure].every(s => typeof s === 'string' && job.test(s)) ||
      !Number.isInteger(p.timeoutSeconds) || p.timeoutSeconds < 1 || p.timeoutSeconds > 3600 ||
      Buffer.byteLength(JSON.stringify(p)) > MiB) throw invalid();
  return p;
}

function read(payload: unknown, path: string): string {
  let value = payload;
  for (const key of path.split('.')) {
    if (!object(value) || !Object.hasOwn(value, key)) throw new Error('Required fields missing from service response.');
    value = value[key];
  }
  if (typeof value !== 'string') throw new Error('Invalid service response format.');
  return value;
}

async function bytes(response: Response, limit: number) {
  if (!response.ok || response.redirected || !response.body || Number(response.headers.get('content-length')) > limit) {
    await response.body?.cancel();
    throw new Error('Could not retrieve response. HTTP ' + response.status);
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    size += chunk.value.byteLength;
    if (size > limit) {
      await reader.cancel();
      throw new Error('Service response exceeded the size limit.');
    }
    chunks.push(chunk.value);
  }
  if (!size) throw new Error('Empty service response.');
  return Buffer.concat(chunks, size);
}

// The caller owns the one-shot approval. Never repeat a POST after a timeout.
export async function executePlan(plan: Plan, inputs: Buffer[], secret: string,
  onJob: (id: string) => void, resumeId?: string, transport: typeof fetch = fetch): Promise<Buffer> {
  const p = validatePlan(plan);
  if (!secret || /[\s\x00-\x1f]/.test(secret) ||
      inputs.reduce((sum, input) => sum + input.length, 0) > 32 * MiB) throw invalid();
  const signal = AbortSignal.timeout(p.timeoutSeconds * 1000);
  const base = { signal, redirect: 'error', credentials: 'omit' } as const;
  const request = async (url: string, body?: string) => {
    const headers = { Authorization: 'Bearer ' + secret, 'Content-Type': 'application/json' };
    const response = await transport(url, body === undefined
      ? { ...base, method: 'GET', headers } : { ...base, method: 'POST', headers, body });
    const raw = await bytes(response, 2 * MiB);
    try { return JSON.parse(raw.toString('utf8')) as unknown; }
    catch { throw new Error('Service response is not JSON.'); }
  };
  let id = resumeId;
  if (id === undefined) {
    const refs = new Set<number>();
    const body = JSON.stringify(p.body, (_, v: unknown) => {
      if (typeof v !== 'string' || !v.startsWith('$input')) return v;
      const index = Number(v.slice(6));
      const input = inputs[index];
      if (!input?.length || v !== '$input' + index || refs.has(index)) throw invalid();
      refs.add(index);
      return 'data:image/png;base64,' + input.toString('base64');
    });
    if (refs.size !== inputs.length) throw invalid();
    id = read(await request(p.submit, body), p.jobField);
    if (!job.test(id)) throw new Error('Invalid job ID.');
    await onJob(id);
  }
  if (!job.test(id)) throw invalid();
  for (;;) {
    const result = await request(p.poll.replace('{id}', id));
    const status = read(result, p.statusField);
    if (p.failure.includes(status)) throw new Error('External job failed.');
    if (status === p.success) {
      const raw = read(result, p.artifactField);
      let url: URL;
      try { url = new URL(raw); } catch { throw invalid(); }
      if (url.protocol !== 'https:' || url.username || url.password || url.port ||
          !p.downloadHosts.includes(url.hostname)) throw invalid();
      return bytes(await transport(url.href, { ...base, method: 'GET' }), 128 * MiB);
    }
    await sleep(5000, undefined, { signal });
  }
}
