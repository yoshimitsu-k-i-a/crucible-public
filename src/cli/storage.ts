import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { assertSafeRelPath, normalizeWinPath } from '../config.js';

type State = 'protected' | 'clean-merged' | 'unknown';
type Entry = {
  path: string;
  kind: 'runtime' | 'worktree' | 'external';
  state: State;
  reason: string;
  bytes: number;
  linksSkipped: number;
  errors: number;
};

function git(root: string, ...args: string[]) {
  return spawnSync('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', ...args], {
    cwd: root, windowsHide: true, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024,
  });
}

// Reject linked parents too. lstat of just the final component would follow them.
function checkPath(target: string): void {
  const prefix = path.parse(target).root;
  let current = prefix;
  for (const segment of target.slice(prefix.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, segment);
    if (fs.lstatSync(current).isSymbolicLink()) throw Error('Linked path');
  }
}

function entry(file: string, kind: Entry['kind']): Entry {
  return { path: file, kind, state: 'unknown', reason: 'unclassified', bytes: 0, linksSkipped: 0, errors: 0 };
}

// Count logical file bytes. Skip nested inventory roots to avoid double counting.
function measure(item: Entry, registered: Set<string>): void {
  const stack = [item.path];
  while (stack.length) {
    const file = stack.pop()!;
    try {
      const stat = fs.lstatSync(file);
      if (stat.isSymbolicLink()) item.linksSkipped++;
      else if (stat.isFile()) item.bytes += stat.size;
      else if (stat.isDirectory()) {
        for (const name of fs.readdirSync(file)) {
          const child = path.join(file, name);
          if (!registered.has(child)) stack.push(child);
        }
      } else item.errors++;
    } catch { item.errors++; }
  }
}

function inspectCheckout(item: Entry, fields: string[], root: string, base: string, registered: Set<string>): void {
  try {
    checkPath(item.path);
    item.reason = 'unverified';
    const marker = path.join(item.path, '.git');
    if (!fs.lstatSync(marker).isFile()) throw Error('Unknown checkout');
    // A stale registration can point to a replacement directory. Do not scan it.
    const pointer = /^gitdir: (.+)$/m.exec(fs.readFileSync(marker, 'utf8'))?.[1];
    if (!pointer) throw Error('Missing pointer');
    const admin = normalizeWinPath(path.resolve(item.path, pointer));
    if (path.relative(path.join(root, '.git', 'worktrees'), path.dirname(admin))) throw Error('Foreign checkout');
    const back = path.join(admin, 'gitdir');
    checkPath(back);
    if (path.relative(marker, path.resolve(admin, fs.readFileSync(back, 'utf8').trimEnd()))) throw Error('Stale pointer');
    measure(item, registered);
    const status = git(item.path, 'status', '--porcelain=v1', '-z', '--ignored=matching', '--untracked-files=normal');
    if (status.status !== 0 || item.errors) throw Error('Incomplete inspection');
    item.state = 'protected';
    if (status.stdout.split('\0').some(line => line && !line.startsWith('!! '))) item.reason = 'dirty';
    else if (fields.some(f => /^locked(?: |$)/.test(f))) item.reason = 'locked';
    else if (status.stdout) item.reason = 'ignored-files';
    else if (item.linksSkipped) item.reason = 'links-skipped';
    else {
      const head = fields.find(f => f.startsWith('HEAD '))?.slice(5);
      if (!head || !base) throw Error('No HEAD');
      const result = git(root, 'merge-base', '--is-ancestor', head, base);
      if (result.status === 1) item.reason = 'unmerged';
      else if (result.status === 0) { item.state = 'clean-merged'; item.reason = 'ancestor-of-primary'; }
      else throw Error('Unknown ancestry');
    }
  } catch (error) {
    item.state = 'unknown';
    const missing = item.reason === 'unclassified' && (error as NodeJS.ErrnoException).code === 'ENOENT';
    item.reason = missing ? 'missing' : 'unverified';
  }
}

function primaryState(root: string) {
  const status = git(root, 'status', '--porcelain=v2', '--branch', '-z', '--untracked-files=normal');
  if (status.status !== 0) return { status: 'unknown', branch: null, ahead: null, behind: null };
  const lines = status.stdout.split('\0');
  const branch = lines.find(s => s.startsWith('# branch.head '))?.slice(14) ?? null;
  const ab = lines.find(s => s.startsWith('# branch.ab '))?.match(/\+(\d+) -(\d+)/);
  return { status: lines.some(s => s && !s.startsWith('# ')) ? 'dirty' : 'clean',
    branch, ahead: ab ? Number(ab[1]) : null, behind: ab ? Number(ab[2]) : null };
}

export function storageInventory(repo: string) {
  repo = normalizeWinPath(repo);
  checkPath(repo);
  checkPath(path.join(repo, '.git'));
  const list = git(repo, 'worktree', 'list', '--porcelain', '-z');
  if (list.status !== 0) throw Error('Cannot list registered Git worktrees.');
  const checkouts = list.stdout.split('\0\0').filter(Boolean).map(record => {
    const [line, ...fields] = record.split('\0');
    const file = line?.slice('worktree '.length);
    if (!file || !path.isAbsolute(file)) throw Error('Invalid Git worktree record.');
    return { file: normalizeWinPath(file), fields };
  });
  const primary = checkouts.shift();
  if (!primary || primary.fields.includes('bare')) throw Error('A non-bare primary checkout is required.');
  const root = primary.file;
  checkPath(path.join(root, '.git'));
  const base = primary.fields.find(f => f.startsWith('HEAD '))?.slice(5) ?? '';
  const registered = new Set(checkouts.map(c => c.file));
  const entries: Entry[] = [];
  for (const { file, fields } of checkouts) {
    const relative = path.relative(root, file);
    const outside = path.isAbsolute(relative) || relative === '..' || relative.startsWith('..' + path.sep);
    const item = entry(file, outside ? 'external' : 'worktree');
    inspectCheckout(item, fields, root, base, registered);
    entries.push(item);
  }

  const runtime = path.join(root, assertSafeRelPath('.crucible-runtime'));
  function group(dir: string): void {
    if (registered.has(dir)) return;
    const item = entry(dir, 'runtime');
    try {
      const stat = fs.lstatSync(dir);
      if (stat.isSymbolicLink()) { item.linksSkipped++; item.reason = 'links-skipped'; }
      else if (stat.isDirectory()) {
        for (const name of fs.readdirSync(dir)) {
          const child = path.join(dir, name);
          if (registered.has(child)) continue;
          if (dir === runtime && ['worktrees', 'evidence'].includes(name)) group(child);
          else {
            const section = entry(child, 'runtime');
            measure(section, registered);
            entries.push(section);
          }
        }
        return;
      } else measure(item, registered);
    } catch (error) {
      if (dir === runtime && (error as NodeJS.ErrnoException).code === 'ENOENT') return;
      item.errors++;
    }
    entries.push(item);
  }
  group(runtime);
  entries.sort((a, b) => b.bytes - a.bytes || a.path.localeCompare(b.path));
  return { root, primary: primaryState(root), primaryHead: base, totalBytes: entries.reduce((n, e) => n + e.bytes, 0), entries };
}

export function renderStorage(report: ReturnType<typeof storageInventory>): string {
  const size = (bytes: number) => (bytes / 1048576).toFixed(2) + ' MiB';
  const p = report.primary;
  return [
    'Storage inventory (read only) — ' + JSON.stringify(report.root),
    'Primary ' + JSON.stringify(p.branch) + '  ' + p.status + (p.ahead === null ? '  upstream unknown'
      : '  ahead=' + p.ahead + ' behind=' + p.behind + (p.ahead && p.behind ? ' (diverged)' : '')),
    'Logical size excluding primary checkout and link targets: ' + size(report.totalBytes),
    ...report.entries.map(e => [size(e.bytes), e.kind, e.state, e.reason,
      'skipped links=' + e.linksSkipped, 'errors=' + e.errors, JSON.stringify(e.path)].join('  ')),
    '',
  ].join('\n');
}
