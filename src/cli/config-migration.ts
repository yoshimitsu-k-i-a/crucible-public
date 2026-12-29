import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { CONFIG_FILE_NAME, isPlainObject, legacyConfigRenames, parseConfig } from '../config.js';

const usage = 'Usage: crucible config migrate [--repo <path>] [--apply] [--json]';

function flags(args: string[]): Set<string> {
  if (args[0] !== 'migrate') throw new Error(usage);
  const seen = new Set<string>();
  for (let i = 1; i < args.length; i++) {
    const arg = args[i]!;
    const flag = arg.startsWith('--repo=') ? '--repo' : arg;
    if (seen.has(flag)) throw new Error(usage);
    seen.add(flag);
    if (flag === '--repo') {
      const value = arg === flag ? args[++i] : arg.slice(7);
      if (!value?.trim() || value.startsWith('--')) throw new Error(usage);
    } else if (flag !== '--apply' && flag !== '--json') throw new Error(usage);
  }
  return seen;
}

// JSON.parse accepts repeated keys by dropping earlier values. Refuse to persist such a rewrite.
function checkUniqueKeys(text: string): void {
  const stack: Set<string>[] = [];
  for (const [token] of text.matchAll(/[{}]|"(?:[^"\\]|\\.)*"\s*:?/g)) {
    if (token === '{') stack.push(new Set());
    else if (token === '}') stack.pop();
    else if (token.endsWith(':')) {
      const key = JSON.parse(token.slice(0, -1)) as string;
      const keys = stack.at(-1)!;
      if (keys.has(key)) throw new Error('Duplicate config key: ' + key);
      keys.add(key);
    }
  }
}

function replaceConfig(file: string, original: string, content: string, mode: number): void {
  const tmp = file + '.' + randomUUID() + '.tmp';
  fs.writeFileSync(tmp, content, { flag: 'wx', mode });
  try {
    if (!fs.lstatSync(file).isFile() || fs.readFileSync(file, 'utf8') !== original) {
      throw new Error('Configuration changed during migration. Preview again.');
    }
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

export function migrateConfig(root: string, args: string[], writeOut: (s: string) => void): number {
  const options = flags(args);
  const file = path.join(root, CONFIG_FILE_NAME);
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.nlink > 1) throw new Error('Expected a regular, unlinked ' + CONFIG_FILE_NAME);
  const original = fs.readFileSync(file, 'utf8');
  const raw: unknown = JSON.parse(original);
  if (!isPlainObject(raw)) throw new Error(CONFIG_FILE_NAME + ' must be a JSON object.');
  checkUniqueKeys(original);
  const renames = legacyConfigRenames(raw).map(([from, to]) => ({ from, to }));
  const errors: string[] = [];
  // The rename table places surgeon → worker before surgeonAdaptiveTimeout → worker.adaptiveTimeout.
  for (const { from, to } of renames) {
    const [source, key] = from.split('.');
    const [target, field] = to.split('.');
    const parent = key ? raw[source!] as Record<string, unknown> : raw;
    const dest: unknown = field ? (Object.hasOwn(raw, target!) ? raw[target!] : (raw[target!] = {})) : raw;
    if (!isPlainObject(dest) || Object.hasOwn(dest, field ?? target!)) {
      errors.push('Conflict moving ' + from + ' to ' + to + '. Resolve manually.');
      continue;
    }
    dest[field ?? target!] = parent[key ?? source!];
    delete parent[key ?? source!];
  }
  if (!errors.length) {
    try { parseConfig(raw); }
    catch (error) { errors.push(error instanceof Error ? error.message : String(error)); }
  }
  const applied = options.has('--apply') && renames.length > 0 && !errors.length;
  if (applied) {
    const indent = original.match(/\n([\t ]+)"/)?.[1] ?? 2;
    const eol = original.includes('\r\n') ? '\r\n' : '\n';
    const content = JSON.stringify(raw, null, indent).replaceAll('\n', eol) + (original.endsWith('\n') ? eol : '');
    replaceConfig(file, original, content, stat.mode);
  }
  const summary = errors.length ? 'Blocked. No changes written.' : applied ? 'Migration applied.' :
    renames.length ? 'Preview only. Run crucible config migrate --apply to write the changes.' : 'No migration needed.';
  writeOut((options.has('--json') ? JSON.stringify({ renames, errors, applied }) :
    [...renames.map(({ from, to }) => from + ' -> ' + to), ...errors, summary].join('\n')) + '\n');
  return errors.length ? 1 : 0;
}
