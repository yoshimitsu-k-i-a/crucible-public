import { execFile } from 'node:child_process';
import { resolveNodeCliArgs } from '../chat/chat-runner.js';

export function execCli(args: string[], cwd: string, cliPath?: string, timeout = 0, maintenanceKey?: string, input?: string): Promise<string> {
  const resolved = resolveNodeCliArgs(args, cliPath);
  delete resolved.env['CRUCIBLE_MAINTENANCE_KEY'];
  if (maintenanceKey) resolved.env['CRUCIBLE_MAINTENANCE_KEY'] = maintenanceKey;
  const maxBuffer = args[0] === 'maintenance' || args[0] === 'pm' ? 16 << 20 : 1 << 20;
  const run = (cmd: string, cmdArgs: string[]): Promise<string> => new Promise((resolve, reject) => {
    const child = execFile(cmd, cmdArgs, { cwd, env: resolved.env, windowsHide: true, timeout, maxBuffer }, (err, stdout, stderr) => {
      if (err) reject(new Error((stderr || stdout || err.message).trim()));
      else resolve(stdout.trim());
    });
    if (input !== undefined) {
      child.stdin?.on('error', reject);
      child.stdin?.end(input);
    }
  });
  if (resolved.command === 'crucible' && process.platform === 'win32') {
    if (resolved.args.some((a) => /[\r\n\0&|<>^%]/.test(a))) {
      return Promise.reject(new Error('Set crucible.cliPath or install crucible globally to pass special characters safely.'));
    }
    return run(process.env['ComSpec'] || 'cmd.exe', ['/d', '/c', 'crucible', ...resolved.args]);
  }
  return run(resolved.command, resolved.args);
}
