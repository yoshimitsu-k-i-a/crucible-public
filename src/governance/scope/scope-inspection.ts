import { execFileSync } from 'node:child_process';
import { globToRegExp } from '../../config.js';
import { collectDomainSubscopes, containsSubscopeGlob, doesPathOrGlobMatchGlob } from '../ontology/ontology-catalog.js';
import type { OntologyDocument, SubsystemConfig } from '../../types.js';

export function trackedScopeFiles(root: string): string[] {
  // Only stage-zero regular files. Never open tracked paths or traverse links.
  return execFileSync('git', ['-C', root, 'ls-files', '--stage', '-z'], {
    windowsHide: true, encoding: 'utf8', maxBuffer: 128 * 1024 * 1024,
  }).split('\0').filter(row => /^100(?:644|755) [a-f0-9]+ 0\t/.test(row))
    .map(row => row.slice(row.indexOf('\t') + 1));
}

function matcher(globs: string[]) {
  const patterns = globs.map(g => {
    const re = globToRegExp(g);
    return process.platform === 'win32' ? new RegExp(re.source, 'i') : re;
  });
  return (file: string) => patterns.some(re => re.test(file));
}

export function countTrackedScopeFiles(root: string, globs: string[]): number | null {
  try {
    return trackedScopeFiles(root).filter(matcher(globs)).length;
  } catch {
    return null;
  }
}

export function inspectScope(doc: OntologyDocument, files: readonly string[], systems: SubsystemConfig[] = []) {
  const grants = doc.appliesTo;
  const declared = doc.subscopes ?? [];
  const ids = new Set([...declared, ...systems].map(s => s.id));
  const matched = files.filter(matcher(grants)).sort();
  const warnings: string[] = [];
  const fullDomain: { id: string; basis: 'grants' | 'tracked-files' }[] = [];
  const reserved: string[] = [];
  const covered = new Set<string>();
  const leafCounts = new Map<string, number>();
  const leafFiles = new Map<string, string[]>();
  const parents = new Set(declared.map(s => s.parentId));
  // A grouping node's inherited union says nothing about how finely files
  // are partitioned. Inspect its own grants and each child's independently.
  const own = new Map(declared.map(s => [s.id, new Set(s.globs)]));
  for (const sub of collectDomainSubscopes(doc, systems)) {
    const direct = own.get(sub.id);
    const globs = direct ? sub.globs.filter(g => direct.has(g)) : sub.globs;
    if (!globs.length) continue;
    const hits = matched.filter(matcher(globs));
    const grantsAll = grants.length > 0 && grants.every(g => globs.some(h => containsSubscopeGlob(h, g)));
    if (grantsAll || (matched.length > 0 && hits.length === matched.length)) {
      fullDomain.push({ id: sub.id, basis: grantsAll ? 'grants' : 'tracked-files' });
      continue;
    }
    reserved.push(...globs);
    for (const file of hits) covered.add(file);
    if (parents.has(sub.id)) continue;
    leafFiles.set(sub.id, hits);
    for (const file of hits) leafCounts.set(file, (leafCounts.get(file) ?? 0) + 1);
  }
  const overlaps = [...leafFiles].map(([id, hits]) => ({
    id, matched: hits.length, shared: hits.filter(f => leafCounts.get(f)! > 1).length,
  })).filter(s => s.shared > 0);
  const remaining = matched.filter(f => !covered.has(f));
  if (fullDomain.length) warnings.push('full-domain-subscope');
  if (overlaps.length) warnings.push('overlapping-leaves');
  const roots = new Set(matched.map(f => f.includes('/') ? f.split('/')[0] : '.'));
  if (roots.size > 1 && remaining.length) warnings.push('multiple-roots');
  if (grants.includes('**')) warnings.push('repository-wide');
  if (grants.filter(g => !/[*?]/.test(g)).length >= 10) warnings.push('many-literal-paths');
  if (remaining.length >= 100) warnings.push('large-unpartitioned-scope');

  const candidates: { id: string; folder: string; files: number; globs: string[]; markdown: string }[] = [];
  let skipped = 0;
  // Split recursive grants one level below their root. Keep enumerated
  // grants grouped by their exact containing directory, never widen them.
  const groups = new Map<string, string[]>();
  for (const f of remaining) {
    if (!/^[\p{L}\p{N}._/-]+$/u.test(f) || f.split('/').some(s => !s || ['.', '..', '.git'].includes(s.toLowerCase()))) {
      skipped++;
      continue;
    }
    const folder = f.slice(0, Math.max(0, f.lastIndexOf('/')));
    const group = groups.get(folder) ?? [];
    group.push(f);
    groups.set(folder, group);
  }
  const selected = new Map<string, string[]>();
  const occupied = new Set<string>();
  for (const file of matched) {
    if (!covered.has(file)) continue;
    const parts = file.split('/');
    parts.pop();
    while (parts.length) { occupied.add(parts.join('/')); parts.pop(); }
  }
  for (const [folder, paths] of groups) {
    const parts = folder.split('/');
    let key = folder;
    for (let i = 1; i < parts.length; i++) {
      const prefix = parts.slice(0, i).join('/');
      if (!occupied.has(parts.slice(0, i + 1).join('/')) && grants.some(g => containsSubscopeGlob(g, prefix + '/**'))) {
        key = parts.slice(0, i + 1).join('/');
        break;
      }
    }
    const bucket = selected.get(key) ?? [];
    for (const file of paths) bucket.push(file);
    selected.set(key, bucket);
  }
  for (const key of selected.keys()) {
    const parts = key.split('/');
    while (parts.length > 1) { parts.pop(); occupied.add(parts.join('/')); }
  }
  for (const [folder, paths] of selected) {
    const recursive = folder + '/**';
    const globs = folder && !occupied.has(folder) && grants.some(g => containsSubscopeGlob(g, recursive))
      && !reserved.some(g => doesPathOrGlobMatchGlob(g, recursive))
      ? [recursive] : paths;
    const stem = (doc.id + '-' + (folder || 'root')).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/-$/, '');
    let id = stem;
    for (let n = 2; ids.has(id); n++) id = stem + '-' + n;
    ids.add(id);
    const quote = (s: string) => '`' + s + '`';
    const markdown = '- ' + quote(id) + ' | ' + (folder || 'Root files') + ' | ' + globs.map(quote).join(', ');
    candidates.push({ id, folder, files: paths.length, globs, markdown });
  }
  return { domain: doc.id, grants: grants.length, matched: matched.length, uncovered: remaining.length, skipped, warnings, fullDomain, overlaps, candidates };
}

export function formatScopeInspection(report: ReturnType<typeof inspectScope>): string {
  return [
    report.domain + ' — tracked=' + report.matched + ', grants=' + report.grants + ', uncovered=' + report.uncovered + ', skipped=' + report.skipped,
    ...report.warnings.map(w => 'Warning: ' + w),
    ...report.fullDomain.map(s => 'Excluded full-domain scope ' + s.id + ' (' + s.basis + ')'),
    ...report.overlaps.map(s => s.id + ' shares ' + s.shared + '/' + s.matched + ' tracked files with other leaves'),
    '## Subscopes', ...report.candidates.map(c => c.markdown), '',
  ].join('\n');
}
