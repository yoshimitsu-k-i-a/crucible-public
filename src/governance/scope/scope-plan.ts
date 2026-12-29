import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { assertSafeRelPath, isGovernanceRelPath, isTier3ProtectedPath, loadConfig, resolveProjectPaths } from '../../config.js';
import { doesPathOrGlobMatchGlob, loadOntologyCatalog, parseOntologyMarkdown, resolveOntologyConfig } from '../ontology/ontology-catalog.js';

function checkComponents(root: string, relative: string, directory = false): void {
  let current = root;
  const parts = relative.split('/');
  for (const [i, part] of parts.entries()) {
    current = join(current, part);
    const stat = lstatSync(current);
    if (stat.isSymbolicLink() || (directory || i < parts.length - 1 ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1)) {
      throw new Error(`Unsafe scope path: ${relative}`);
    }
  }
}

function requireTrackedFiles(root: string, files: string[]): void {
  const entries = execFileSync('git', ['--literal-pathspecs', 'ls-files', '--stage', '-z', '--', ...files],
    { cwd: root, encoding: 'utf8', windowsHide: true }).split('\0');
  const tracked = new Set(entries.filter(e => /^100(?:644|755) [a-f0-9]+ 0\t/.test(e)).map(e => e.slice(e.indexOf('\t') + 1)));
  for (const file of files) {
    if (!tracked.has(file)) throw new Error(`Expected an exact tracked regular file: ${file}`);
  }
}

function appendValues(line: string, values: string[]): string {
  const end = line.trimEnd();
  const at = end.endsWith(']') ? end.length - 1 : end.length;
  return end.slice(0, at) + ', ' + values.join(', ') + line.slice(at);
}

const covers = (globs: string[], file: string) =>
  globs.some(g => doesPathOrGlobMatchGlob(file.toLowerCase(), g.toLowerCase()));

/** Compute the proposed ontology edit without writing to the repository. */
export function materializeScopePlan(root: string, domain: string, subscope: string, paths: string[]): {
  path: string; before: string; after: string;
} {
  const config = loadConfig(root);
  const project = resolveProjectPaths(root, config);
  const rules = resolveOntologyConfig(config.rules);
  checkComponents(root, rules.dir, true);
  const catalog = loadOntologyCatalog({ repoRoot: root, config: rules }).filter(d => d.status === 'active');
  const doc = catalog.find(d => d.id === domain);
  if (!doc?.appliesTo.length) throw new Error(`Missing active domain with existing scope: ${domain}`);
  const sub = doc.subscopes?.find(s => s.id === subscope);
  if (subscope && !sub) throw new Error(`Unknown explicit subscope: ${subscope}`);
  checkComponents(root, doc.filePath);
  const before = readFileSync(join(root, doc.filePath), 'utf8');
  if (parseOntologyMarkdown(domain, doc.filePath, before).errors.length) throw new Error('Invalid source ontology');

  const additions: string[] = [], subAdditions: string[] = [];
  for (const file of new Set(paths)) {
    if (assertSafeRelPath(file) !== file || !/^[\p{L}\p{N}_@+./-]+$/u.test(file) ||
        file.split('/').some(p => p.startsWith('.') || p.endsWith('.')) ||
        /(?:^|[\/._-])(?:secrets?|credentials?|id_rsa|id_ed25519|pem|key|pfx|p12)(?:[\/._-]|$)/i.test(file) ||
        /(?:^|\/)(?:AGENTS|CLAUDE|ESSENTIAL|CRUCIBLE)\.md$/i.test(file) ||
        file.toLowerCase().startsWith(rules.dir.toLowerCase() + '/') ||
        isGovernanceRelPath(file.toLowerCase(), project) || isTier3ProtectedPath(file.toLowerCase(), project) ||
        covers(config.e2e?.protectedPaths ?? [], file)) throw new Error(`Unsafe scope path: ${file}`);
    checkComponents(root, file);
    const owner = catalog.find(d => d.id !== domain && covers(d.appliesTo, file));
    if (owner) throw new Error(`${file} already owned by domain ${owner.id}`);
    if (sub && doc.subscopes?.some(s => s !== sub && covers(s.globs, file))) {
      throw new Error(`${file} already owned by another subscope`);
    }
    if (covers(sub ? sub.globs : doc.appliesTo, file)) throw new Error('Already in scope: ' + file);
    if (!covers(doc.appliesTo, file)) additions.push(file);
    if (sub && !covers(sub.globs, file)) subAdditions.push(file);
  }
  requireTrackedFiles(root, [doc.filePath, ...new Set(paths)]);
  if (!additions.length && !subAdditions.length) throw new Error('No scope expansion required');
  const lines = before.split('\n');
  if (sub && subAdditions.length) {
    const i = sub.line! - 1;
    const fields = lines[i]!.split('|');
    const grants = subAdditions.map(f => '`' + f + '`');
    fields[2] = sub.globs.length ? appendValues(fields[2]!, grants) : fields[2]!.replace('-', grants.join(', '));
    lines[i] = fields.join('|');
  }
  if (additions.length) {
    const i = lines.findIndex(l => /^\s*(?:[-*]\s+)?(?:\*\*)?(?:applies[-_]?to|paths|scope)(?:\*\*)?\s*:(?:\*\*)?/i.test(l));
    if (i < 0) throw new Error('Missing AppliesTo metadata');
    const line = lines[i]!;
    if (/^\s*(?:applies[-_]?to|paths|scope)\s*:\s*$/i.test(line)) {
      const indent = /^(\s*)-\s+/.exec(lines[i + 1] ?? '')?.[1] ?? '  ';
      lines.splice(i + 1, 0, ...additions.map(f => indent + '- ' + f + (line.endsWith('\r') ? '\r' : '')));
    } else lines[i] = appendValues(line, additions);
  }
  const after = lines.join('\n');
  const { document, errors } = parseOntologyMarkdown(domain, doc.filePath, after);
  const updated = document.subscopes?.find(s => s.id === subscope);
  if (errors.length || [...doc.appliesTo, ...additions].some(g => !document.appliesTo.includes(g)) ||
      (sub && [...sub.globs, ...subAdditions].some(g => !updated?.globs.includes(g)))) {
    throw new Error('Could not preserve ontology scope');
  }
  return { path: doc.filePath, before, after };
}
