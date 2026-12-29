import { isDeepStrictEqual } from 'node:util';
import { replaceArray } from './json-array.js';

export interface MaintenanceEdit { path: string; selector?: string; find: string; text: string }
export class EditMismatch extends Error {}

function mismatch(path: string, reason: string): never {
  throw new EditMismatch(path + '　' + reason);
}

function updateList(values: string[], { path, find, text }: MaintenanceEdit) {
  if (!text.trim() || /[\r\n]/.test(text)) throw Error('追加・置換する値は空でない1行で指定してください。');
  if (values.includes(text)) mismatch(path, '追加する値が既に存在します。');
  if (!find) return [...values, text];
  if (values.filter(x => x === find).length !== 1) mismatch(path, '置換元の項目が一意に一致しません。');
  return values.map(x => x === find ? text : x);
}

export function selectedArray(source: string, selector: string, path: string) {
  const parse = (s: string) => JSON.parse(s.replace(/^\uFEFF/, ''));
  const raw = parse(source);
  const keys = selector.slice(1).split('/');
  const field = keys.pop()!;
  const route: (number | string)[] = [];
  const missing = (): never => mismatch(path, '配列を一意に特定できません。' + selector);
  let node = raw;
  for (const key of keys) {
    if (Array.isArray(node)) {
      const match = /^(id|name)=(.+)$/.exec(key);
      if (!match) return missing();
      const hits = node.flatMap((v, i) => v?.[match[1]!] === match[2] ? [i] : []);
      if (hits.length !== 1) return missing();
      route.push(hits[0]!);
      node = node[hits[0]!];
    } else {
      if (!node || typeof node !== 'object' || !Object.hasOwn(node, key)) return missing();
      route.push(key);
      node = node[key];
    }
  }
  if (!node || Array.isArray(node) || !Object.hasOwn(node, field) || !Array.isArray(node[field]) ||
      node[field].some((item: unknown) => typeof item !== 'string')) return missing();
  return { raw, node, field, route, parse };
}

function jsonEdit(source: string, selector: string, edit: MaintenanceEdit) {
  const { raw, node, field, route, parse } = selectedArray(source, selector, edit.path);
  node[field] = updateList(node[field], edit);
  const result = replaceArray(source, route, field, node[field]);
  if (!isDeepStrictEqual(parse(result), raw)) throw Error('JSON の対象以外が変更されました。');
  return result;
}

function literal(source: string, { path, find, text }: MaintenanceEdit, spans?: EditSpan[]) {
  const at = find ? source.indexOf(find) : source.length;
  if (at < 0) mismatch(path, '置換元が見つかりません。');
  if (find && at !== source.lastIndexOf(find)) mismatch(path, '置換元が複数箇所に一致します。');
  if (spans) {
    if (!find || !spans.some(r => at >= r.start && at + find.length <= r.end)) throw Error('選択した編集範囲外です。');
    const delta = text.length - find.length;
    for (const span of spans) {
      if (span.start > at) span.start += delta;
      if (span.end > at) span.end += delta;
    }
  }
  return source.slice(0, at) + text + source.slice(at + find.length);
}

export function markdownSections(source: string) {
  let fence = '';
  const headings = [], applies = [];
  for (const line of source.matchAll(/^([^\r\n]*)(?:\r?\n|$)/gm)) {
    const value = line[1]!;
    if (fence) {
      const close = value.trim();
      if (close.length >= fence.length && [...close].every(c => c === fence[0])) fence = '';
      continue;
    }
    const marker = /^ {0,3}(\x60{3,}|~{3,})/.exec(value);
    if (marker) { fence = marker[1]!; continue; }
    const title = /^ {0,3}(#{1,6})[ \t]+(.+)$/.exec(value);
    if (title) headings.push({ level: title[1]!.length, name: title[2]!.trim(), at: line.index, body: line.index + line[0].length });
    const meta = /^- \*\*AppliesTo:\*\*[ \t]*(.+)$/.exec(value);
    if (meta) applies.push({ at: line.index, value, list: meta[1]! });
  }
  return { headings, applies };
}

interface SectionBoundary { body: number; trailing: number }

function markdownEdit(source: string, selector: string, edit: MaintenanceEdit, section?: SectionBoundary) {
  const { headings, applies } = markdownSections(source);
  if (selector === 'AppliesTo') {
    if (applies.length !== 1) mismatch(edit.path, 'AppliesTo が一意に一致しません。');
    if (edit.text.includes(',') || edit.text !== edit.text.trim()) throw Error('対象パスは1件ずつ指定してください。');
    const { at, value, list } = applies[0]!;
    const items = updateList(list.split(',').map(x => x.trim()), edit);
    return source.slice(0, at + value.length - list.length) + items.join(', ') + source.slice(at + value.length);
  }
  const hits = headings.filter(h => 'section:' + h.name === selector);
  if (hits.length !== 1) mismatch(edit.path, '見出しが一意に一致しません。' + selector);
  const { body, level } = hits[0]!;
  const end = headings.find(h => h.at >= body && h.level <= level)?.at ?? source.length;
  if (section && (section.body !== body || section.trailing !== source.length - end)) {
    throw Error('編集中に見出しの範囲が変わりました。');
  }
  if (body === source.length && !source.endsWith('\n')) mismatch(edit.path, '見出しの後に改行が必要です。');
  const updated = literal(source.slice(body, end), edit);
  if (end < source.length && updated && !updated.endsWith('\n')) throw Error('次の見出しの前に改行が必要です。');
  return source.slice(0, body) + updated + source.slice(end);
}

export interface EditSpan { start: number; end: number }

export function editMaintenanceText(source: string, edit: MaintenanceEdit, spans?: EditSpan[], section?: SectionBoundary): string {
  const { path, selector = '' } = edit;
  if (spans && selector) throw Error('行・関数の抜粋では文字列置換を使用してください。');
  if (selector.startsWith('/') && path.endsWith('.json')) return jsonEdit(source, selector, edit);
  const normalize = (s: string) => source.includes('\r\n') && !/(?<!\r)\n/.test(source) ? s.replace(/\r?\n/g, '\r\n') : s;
  const normalized = { ...edit, find: normalize(edit.find), text: normalize(edit.text) };
  if (!selector) return literal(source, normalized, spans);
  if (path.endsWith('.md') && (selector === 'AppliesTo' || selector.startsWith('section:'))) {
    return markdownEdit(source, selector, normalized, section);
  }
  throw Error('ファイル形式と編集方法が一致しません。');
}
