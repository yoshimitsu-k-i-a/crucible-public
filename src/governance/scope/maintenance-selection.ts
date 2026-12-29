import { lstatSync, readFileSync } from 'node:fs';
import { isSupportedSourceFile, parseSourceStructure } from '../../intelligence/indexing/code-index-parser.js';
import { markdownSections, selectedArray, type EditSpan } from './maintenance-edit.js';
import { checkedMaintenancePath } from './maintenance-git.js';

export interface Selection {
  path: string;
  role: 'edit' | 'read';
  source?: string;
  spans?: EditSpan[];
  selector?: string;
  section?: { body: number; trailing: number };
  excerpts?: { from?: number; to?: number; content: string }[];
}

function invalid(path: string): never {
  throw Error(path + ' の対象が不正または一意に特定できません。行範囲（例 10-30）も指定できます。');
}

function excerpt(path: string, source: string, spec: string) {
  if (path.endsWith('.json') && spec.startsWith('/')) {
    const { node, field } = selectedArray(source, spec, path);
    return { selector: spec, excerpts: [{ content: JSON.stringify(node[field]) }] };
  }
  if (path.endsWith('.md') && spec.startsWith('section:')) {
    const { headings } = markdownSections(source);
    const matches = headings.filter(h => 'section:' + h.name === spec);
    if (matches.length !== 1) invalid(path);
    const { body, level } = matches[0]!;
    const end = headings.find(h => h.at >= body && h.level <= level)?.at ?? source.length;
    return { selector: spec, section: { body, trailing: source.length - end }, excerpts: [{ content: source.slice(body, end) }] };
  }
  const starts = [0];
  for (const m of source.matchAll(/\n/g)) if (m.index + 1 < source.length) starts.push(m.index + 1);
  let symbols: ReturnType<typeof parseSourceStructure>['symbols'] | undefined;
  const ranges = spec.split(',').map(part => {
    const name = part.trim();
    const lines = /^(\d+)(?:-(\d+))?$/.exec(name);
    if (lines) {
      const from = Number(lines[1]), to = Number(lines[2] ?? lines[1]);
      if (!source || from < 1 || to < from || to > starts.length) invalid(path);
      return { from, to };
    }
    if (!name || !isSupportedSourceFile(path)) invalid(path);
    symbols ??= parseSourceStructure(path, source).symbols;
    const hits = symbols.filter(s => s.qualifiedName === name || s.name === name);
    if (hits.length !== 1) invalid(path);
    const { startLine: from, endLine: to } = hits[0]!;
    if (to > starts.length || from < 1 || to < from) invalid(path);
    return { from, to };
  }).sort((a, b) => a.from - b.from);
  const merged: typeof ranges = [];
  for (const r of ranges) {
    const last = merged.at(-1);
    if (last && r.from <= last.to + 1) last.to = Math.max(last.to, r.to);
    else merged.push(r);
  }
  const spans = merged.map(({ from, to }) => ({ start: starts[from - 1]!, end: starts[to] ?? source.length }));
  const excerpts = merged.map((r, i) => ({ ...r, content: source.slice(spans[i]!.start, spans[i]!.end) }));
  return { spans, excerpts };
}

// Positions refer to the ordered approved paths bound to the preview digest.
export function resolveSelection(directory: string, paths: string[], raw: unknown): Selection[] {
  if (!Array.isArray(raw) || raw.length !== paths.length) throw Error('対象ファイルの選択を確認してください。');
  const result: Selection[] = [];
  for (const [index, path] of paths.entries()) {
    const item: unknown = raw[index];
    if (item === null) continue;
    if (!Array.isArray(item) || item.length !== 2) invalid(path);
    const [role, spec] = item;
    if ((role !== 'read' && role !== 'edit') || typeof spec !== 'string' ||
        spec.length > 512 || spec !== spec.trim() || /[\x00-\x1f\p{Bidi_Control}]/u.test(spec)) invalid(path);
    if (!spec) {
      result.push({ path, role });
      continue;
    }
    const file = checkedMaintenancePath(directory, path);
    const st = lstatSync(file, { throwIfNoEntry: false });
    if (!st?.isFile() || st.size > 512 * 1024) invalid(path);
    const source = readFileSync(file, 'utf8');
    if (/[\0\uFFFD]/.test(source)) invalid(path);
    result.push({ path, role, source, ...excerpt(path, source, spec) });
  }
  if (!result.length) throw Error('編集対象または参照専用のファイルを選んでください。');
  return result;
}
