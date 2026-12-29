import path from 'node:path';

export interface EnvironmentProfile {
  requires: string[];
  prepare: { command: string; args: string[]; timeoutMs: number }[];
  verify: { fileExists: string; noBom: boolean }[];
  unsetEnv: string[];
  autoRepair: boolean;
  maxRetries: number;
}
export interface EnvironmentConfig {
  profiles: Record<string, EnvironmentProfile>;
  workerProfile?: string;
  verifyProfile?: string;
}
function check(ok: unknown, key: string): asserts ok {
  if (!ok) throw new Error('Invalid environment.' + key);
}
function object(v: unknown, keys: string[]): Record<string, unknown> {
  check(v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).every(k => keys.includes(k)), keys.join('/'));
  return v as Record<string, unknown>;
}
function list(v: unknown): unknown[] {
  if (v === undefined) return [];
  check(Array.isArray(v) && v.length <= 64, 'list');
  return v;
}
function strings(v: unknown): string[] {
  return list(v).map(x => {
    check(typeof x === 'string' && !x.includes('\0'), 'argument');
    return x;
  });
}
function binary(v: unknown): string {
  check(typeof v === 'string' && /^[a-zA-Z0-9_][\w.-]*$/.test(v), 'executable');
  return v;
}
export function parseEnvironment(raw: unknown): EnvironmentConfig {
  const e = object(raw, ['profiles','workerProfile','verifyProfile']);
  check(e.profiles && typeof e.profiles === 'object' && !Array.isArray(e.profiles), 'profiles');
  const result: EnvironmentConfig = { profiles: Object.create(null) };
  for (const [key,value] of Object.entries(e.profiles)) {
    check(/^[a-zA-Z0-9][\w-]*$/.test(key), 'profile name');
    const p = object(value, ['requires','prepare','verify','unsetEnv','autoRepair','maxRetries']);
    const maxRetries = p.maxRetries ?? 0;
    check(typeof maxRetries === 'number' && Number.isInteger(maxRetries) && maxRetries >= 0 && maxRetries <= 2, 'maxRetries');
    check(p.autoRepair === undefined || typeof p.autoRepair === 'boolean', 'autoRepair');
    const unsetEnv = strings(p.unsetEnv);
    check(unsetEnv.every(x => /^[A-Za-z_]\w*$/.test(x) && !/^path$/i.test(x)), 'unsetEnv');
    const verify = list(p.verify).map(x => {
      const v = object(x, ['fileExists','noBom']);
      const fileExists = v.fileExists;
      check(typeof fileExists === 'string' && !path.win32.isAbsolute(fileExists) &&
        !fileExists.split(/[\\/]/).some(part => !part || /[:\0]|[. ]$/.test(part)), 'fileExists');
      check(v.noBom === undefined || typeof v.noBom === 'boolean', 'noBom');
      return { fileExists, noBom: v.noBom === true };
    });
    check(verify.length, 'verify');
    const prepare = list(p.prepare).map(x => {
      const step = object(x, ['command','args','timeoutMs']);
      const timeoutMs = step.timeoutMs ?? 120000;
      check(typeof timeoutMs === 'number' && Number.isInteger(timeoutMs) && timeoutMs >= 100 && timeoutMs <= 900000, 'timeoutMs');
      return { command: binary(step.command), args: strings(step.args), timeoutMs };
    });
    result.profiles[key] = { requires: list(p.requires).map(binary), prepare, verify, unsetEnv, autoRepair: p.autoRepair === true, maxRetries };
  }
  for (const k of ['workerProfile','verifyProfile'] as const) {
    const id = e[k];
    if (id === undefined) continue;
    check(typeof id === 'string' && Object.hasOwn(result.profiles, id), k);
    result[k] = id;
  }
  return result;
}
