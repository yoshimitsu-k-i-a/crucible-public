import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import type { EnvironmentConfig, EnvironmentProfile } from './environment-profile.js';
import { runChildProcess } from '../../execution/runners/process-runner.js';
import { startExecutionSpanSafe, finishExecutionSpanSafe } from '../../observability/telemetry/execution-telemetry.js';

function executable(name: string, env: NodeJS.ProcessEnv) {
  if (name === 'node') return process.execPath;
  const suffix = process.platform === 'win32' && !name.toLowerCase().endsWith('.exe') ? '.exe' : '';
  for (const dir of (env.PATH ?? env.Path ?? '').split(path.delimiter)) {
    if (!path.isAbsolute(dir)) continue;
    const file = path.join(dir, name + suffix);
    if (fs.statSync(file, { throwIfNoEntry: false })?.isFile()) return fs.realpathSync(file);
  }
  throw new Error('Environment requires executable: ' + name);
}
function missingFiles(cwd: string, profile: EnvironmentProfile) {
  const missing: string[] = [];
  for (const { fileExists, noBom } of profile.verify) {
    let file = cwd;
    for (const part of fileExists.split(/[\\/]/)) {
      file = path.join(file, part);
      const stat = fs.lstatSync(file, { throwIfNoEntry: false });
      if (!stat) { missing.push(fileExists); break; }
      if (stat.isSymbolicLink()) throw new Error('Environment path is a link: ' + fileExists);
    }
    if (missing.includes(fileExists)) continue;
    if (!fs.statSync(file).isFile()) throw new Error('Expected file: ' + fileExists);
    if (noBom) {
      const fd = fs.openSync(file, 'r');
      try {
        const head = Buffer.alloc(3);
        fs.readSync(fd, head, 0, 3, 0);
        if (head.toString('hex') === 'efbbbf') throw new Error('UTF-8 BOM: ' + fileExists + ' (Worker review required)');
      } finally { fs.closeSync(fd); }
    }
  }
  return missing;
}
export function environmentPlan(root: string, config: EnvironmentConfig | undefined, name: string, env = process.env) {
  const profile = config && Object.hasOwn(config.profiles, name) ? config.profiles[name] : undefined;
  if (!profile) throw new Error('Unknown environment profile: ' + name);
  const repo = fs.realpathSync(root);
  const commands = profile.prepare.map(step => ({ ...step, command: executable(step.command, env) }));
  const plan = { repo, name, profile, commands };
  const digest = createHash('sha256').update(JSON.stringify(plan)).digest('hex');
  const grant = path.join(os.homedir(), '.crucible', 'environment-approvals', digest);
  return { plan, digest, grant, approved: fs.existsSync(grant) && fs.readFileSync(grant, 'utf8') === digest };
}
export function approveEnvironment(root: string, config: EnvironmentConfig | undefined, name: string, digest: string) {
  const current = environmentPlan(root, config, name);
  if (digest !== current.digest) throw new Error('Review the current environment plan before approval');
  if (current.approved) return;
  fs.mkdirSync(path.dirname(current.grant), { recursive: true, mode: 0o700 });
  fs.writeFileSync(current.grant, digest, { flag: 'wx', mode: 0o600 });
}
class ApprovalRequired extends Error {}
export async function ensureEnvironment(root: string, cwd: string, config: EnvironmentConfig | undefined, name: string,
  owner: string, base = process.env, signal?: AbortSignal, chatSessionId?: string): Promise<NodeJS.ProcessEnv> {
  const span = startExecutionSpanSafe(root, { workOrderId: owner, actor: 'E', stage: 'environment',
    chatSessionId: chatSessionId ?? null, detailSummary: name });
  let attempts = 0;
  try {
    const target = fs.realpathSync(cwd);
    const { plan, approved } = environmentPlan(root, config, name, base);
    const relative = path.relative(plan.repo, target);
    if (path.isAbsolute(relative) || relative === '..' || relative.startsWith('..' + path.sep)) {
      throw new Error('Environment target outside approved repository');
    }
    const p = plan.profile;
    const env = { ...base };
    if (p.unsetEnv.length && !approved) throw new ApprovalRequired('Environment approval required: crucible environment plan ' + name);
    for (const key of Object.keys(env)) if (p.unsetEnv.some(k => k.toUpperCase() === key.toUpperCase())) delete env[key];
    for (const tool of p.requires) executable(tool, env);

    const check = async () => {
      signal?.throwIfAborted();
      let missing = missingFiles(target, p);
      if (!missing.length) return;
      if (!p.autoRepair || !plan.commands.length) throw new Error('Missing: ' + missing.join(', '));
      if (!approved) throw new ApprovalRequired('Environment approval required: crucible environment plan ' + name);
      for (attempts = 1; attempts <= p.maxRetries + 1; attempts++) {
        let failure = '';
        for (const step of plan.commands) {
          signal?.throwIfAborted();
          const result = await runChildProcess({ ...step, cwd: target, env, ...(signal ? { signal } : {}) });
          if (result.exitCode !== 0) {
            failure = 'Preparation failed (' + result.exitCode + '): ' + (result.stderr || result.stdout).slice(-500);
            break;
          }
        }
        signal?.throwIfAborted();
        missing = missingFiles(target, p);
        if (!failure && !missing.length) return;
        if (attempts > p.maxRetries) throw new Error(failure || 'Still missing: ' + missing.join(', '));
      }
    };
    const { withVerifyLock } = await import('../../execution/worktree/worktree-locks.js');
    await withVerifyLock(root, check, {
      lockGroup: 'environment-prepare', lockScope: 'worktree', worktreePath: target,
      observation: { slug: owner, spanId: span },
    });
    finishExecutionSpanSafe(root, span, { status: 'PASSED', detailSummary: name + ' attempts=' + attempts });
    return env;
  } catch (error) {
    finishExecutionSpanSafe(root, span, { status: signal?.aborted ? 'HALTED' : error instanceof ApprovalRequired ? 'BLOCKED' : 'FAILED', detailSummary: name + ' attempts=' + attempts });
    throw error;
  }
}
