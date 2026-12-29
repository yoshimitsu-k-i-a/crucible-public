import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { assertSafeRelPath, assertSafeSlug, CONFIG_FILE_NAME, isPlainObject, normalizeWinPath, parseConfig } from '../../config.js';
import { parseE2eCheckLine } from '../../verification/evidence/e2e-check-parser.js';
import { loadOntologyCatalog, matchRubricRef, parseOntologyMarkdown, resolveOntologyConfig } from './ontology-catalog.js';
import { loadRubricCatalog, resolveRubricConfig } from '../../verification/review/rubric-catalog.js';
import { validateSafeRasterImageFile } from '../../intelligence/context/session-attachments.js';

const areas = ['essential', 'ontology', 'rubric', 'capture'];
const fields = ['area', 'id', 'find', 'text'];
export const qualityEditSchema = {
  type: 'array', minItems: 1, maxItems: 24,
  items: {
    type: 'object', additionalProperties: false, required: fields,
    properties: {
      area: { type: 'string', enum: areas }, id: { type: 'string' },
      find: { type: 'string' }, text: { type: 'string' },
    },
  },
};

export const qualityDraftGuide = [
  'Read the current project first. Draft minimal edits only, never change files or execute capture commands. Use the language of the project.',
  'Each edit is {area,id,find,text}. Supply no paths as IDs. For Markdown, find must match exactly once (literal, use LF), or "" to append a new block. Changes are sequential.',
  'essential: use id "" for ESSENTIAL.md. Record product purpose, exceptions and decisions, not an implementation transcript.',
  'ontology: existing domain slug only. Update ## Responsibility, ## Public Contracts (- `id` | description), ## Product Invariants (- [blocking] `id` | rule), or add rubric references to the header. Preserve scope, status and technical rules.',
  'rubric: use the rubric slug. Example {"area":"rubric","id":"shape","find":"","text":"- [blocking] `shape.side` | The side silhouette matches the approved profile."}. Bind new criteria to the relevant ontology with a Rubrics header reference such as shape.*.',
  'capture: preset slug, find "", text is a JSON string for one partial inspector.capturePresets upsert. Allowed fields: label, description, command, domains, timeoutMs, review. Reuse existing commands when possible. For a new preset specify a single-line command backed by an existing project script.',
  'For review use {changedGlobs:[...],views:[{target,output}]} with 1–12 distinct outputs and existing repo-owned raster targets. Keep related views in one preset. Never invent missing assets.',
].join('\n');

type Edit = { area: string; id: string; find: string; text: string };
type DraftFile = { path: string; before: string | null; after: string };
const device = /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i;
const unsafeText = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u2028\u2029\ufeff\p{Bidi_Control}\p{Cs}]|\r(?!\n)/u;
const unsafeField = /[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/u;
const limit = 768 * 1024;

function checkEdit(raw: unknown): Edit {
  if (!isPlainObject(raw) || Object.keys(raw).length !== fields.length ||
      fields.some(k => !Object.hasOwn(raw, k) || typeof raw[k] !== 'string' || raw[k].length > 65536 || unsafeText.test(raw[k]))) {
    throw Error('Invalid quality edit fields or unsafe text.');
  }
  const edit = raw as Edit;
  if (!areas.includes(edit.area) || !edit.text.trim() ||
      (edit.area === 'essential' ? edit.id !== '' : assertSafeSlug(edit.id) !== edit.id || device.test(edit.id) || edit.id.length > 120)) {
    throw Error('Invalid quality edit area, id or text.');
  }
  return edit;
}

function checkedParts(relative: string) {
  const parts = assertSafeRelPath(relative).split('/');
  if (parts.some(p => device.test(p) || /[. ]$|[:*?"<>|]/.test(p) || /^\.(git|crucible-runtime)$/i.test(p) || unsafeField.test(p))) {
    throw Error('Unsafe quality file name.');
  }
  return parts;
}

// Walk even the ancestors of missing files. New Markdown must never land under a linked directory.
function safeFile(root: string, relative: string, directory = false): string | null {
  const parts = checkedParts(relative);
  let file = root;
  for (const [i, part] of parts.entries()) {
    file = join(file, part);
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (!stat) return null;
    if (directory || i + 1 < parts.length ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1) {
      throw Error('Quality changes require regular, unlinked files and directories.');
    }
  }
  return file;
}

function readSource(root: string, path: string): string | null {
  const file = safeFile(root, path);
  if (!file) return null;
  if (lstatSync(file).size > limit) throw Error('Quality file exceeds the preview size limit.');
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(readFileSync(file));
}

function editMarkdown(source: string, edit: Edit): string {
  const eol = source.includes('\r\n') ? '\r\n' : '\n';
  const find = edit.find.replace(/\r?\n/g, eol);
  const text = edit.text.replace(/\r?\n/g, eol);
  if (!find) return source + (source ? (source.endsWith('\n') ? eol : eol + eol) : '') + text + (text.endsWith('\n') ? '' : eol);
  const offset = source.indexOf(find);
  if (!find.trim() || offset < 0 || source.lastIndexOf(find) !== offset) throw Error('Markdown replacement needs a unique match.');
  return source.slice(0, offset) + text + source.slice(offset + find.length);
}

function validateDomain(id: string, file: DraftFile) {
  if (file.before === null) throw Error('Only existing ontology domains can be edited.');
  const before = parseOntologyMarkdown(id, file.path, file.before).document;
  const { document, errors } = parseOntologyMarkdown(id, file.path, file.after);
  if (errors.length) throw Error('Invalid ontology edit: ' + errors[0]!.code);
  // Ignore location shifts when the product sections grow.
  const fixed = (d: typeof before) => JSON.stringify([
    d.title, d.status, d.appliesTo, d.subscopes, d.concepts, d.invariants, d.checks, d.metricTargets, d.playbook,
  ], (k, v) => k === 'line' ? undefined : v);
  if (fixed(before) !== fixed(document) || before.rubricRefs.some(ref => !document.rubricRefs.includes(ref))) {
    throw Error('Cannot alter ontology ownership, technical rules or existing rubric bindings.');
  }
  return document;
}

function validateRubrics(root: string, files: DraftFile[], cfg: ReturnType<typeof resolveRubricConfig>) {
  const catalog = loadRubricCatalog({ repoRoot: root, config: cfg }).filter(item => !files.some(f => f.path === item.filePath));
  const ids = new Set(catalog.map(item => item.id));
  for (const file of files) {
    let count = 0, fence = false;
    for (const line of file.after.split(/\r?\n/)) {
      if (/^\s*(?:```|~~~)/.test(line)) { fence = !fence; continue; }
      if (fence || !/^\s*-\s+/.test(line)) continue;
      const check = parseE2eCheckLine(line);
      if (!check || ids.has(check.id) || check.criterion.length > cfg.maxCriterionChars) {
        throw Error('Invalid, oversized or duplicate rubric criterion.');
      }
      ids.add(check.id);
      catalog.push({ ...check, domain: file.path.slice(cfg.dir.length + 1, -3), filePath: file.path });
      count++;
    }
    if (!count || count > cfg.maxChecksPerDomain || fence) throw Error('Invalid rubric size or unclosed fence.');
  }
  return catalog;
}

// Resolve the proposed cross-file references before the human reviews the diff.
function checkBindings(root: string, files: DraftFile[], ontology: ReturnType<typeof resolveOntologyConfig>,
  rubric: ReturnType<typeof resolveRubricConfig>): string[] {
  if (!files.some(f => f.path.includes('/'))) return [];
  for (const { dir } of [ontology, rubric]) safeFile(root, dir, true);
  const rubrics = files.filter(f => f.path.includes('/rubrics/'));
  const catalog = validateRubrics(root, rubrics, rubric);
  const seen = new Set<string>(), bound = new Set<string>(), warnings: string[] = [];
  const domains = loadOntologyCatalog({ repoRoot: root, config: ontology });
  if (files.some(f => f.path.includes('/ontology/') && !domains.some(d => d.filePath === f.path))) {
    throw Error('Only existing ontology domains can be edited.');
  }
  for (const original of domains) {
    const edit = files.find(f => f.path === original.filePath);
    const doc = edit ? validateDomain(original.id, edit) : original;
    for (const rule of [...(doc.productInvariants ?? []), ...doc.invariants]) {
      if (seen.has(rule.id)) throw Error('Duplicate invariant across domains: ' + rule.id);
      seen.add(rule.id);
    }
    for (const ref of doc.rubricRefs) {
      const items = matchRubricRef(catalog, ref);
      if (!items.length && !original.rubricRefs.includes(ref)) throw Error('Unknown rubric reference: ' + ref);
      if (doc.status === 'active') for (const item of items) bound.add(item.id);
    }
  }
  for (const item of catalog) {
    if (!bound.has(item.id) && rubrics.some(f => f.path === item.filePath)) warnings.push(item.id);
  }
  return warnings.length ? ['有効なドメインから参照されていない評価基準があります。自動レビューに含まれない可能性があります。 ' + warnings.join(', ')] : [];
}

// Change only the capture list. Keep all other project-specific keys and formatting byte-for-byte.
function renderConfig(source: string, raw: Record<string, unknown>, presets: unknown[]): string {
  const eol = source.includes('\r\n') ? '\r\n' : '\n';
  const indent = source.match(/\n([ \t]+)"/)?.[1] ?? (source.includes('\n') ? '  ' : '');
  const format = (value: unknown, level: number) => JSON.stringify(value, null, indent).replace(/\n/g, eol + indent.repeat(level));
  const key = /"capturePresets"\s*:\s*(?=\[)/.exec(source);
  let next: string;
  if (key) {
    const start = key.index + key[0].length;
    let depth = 0, end = -1;
    for (const token of source.slice(start).matchAll(/"(?:[^"\\]|\\.)*"|[\[\]]/g)) {
      if (token[0] === '[') depth++;
      if (token[0] === ']' && --depth === 0) { end = start + token.index + 1; break; }
    }
    next = source.slice(0, start) + format(presets, 2) + source.slice(end);
  } else {
    const section = /"inspector"\s*:\s*\{/.exec(source);
    const offset = section ? section.index + section[0].length : source.indexOf('{') + 1;
    const level = section ? 2 : 1;
    const prop = section ? '"capturePresets": ' + format(presets, 2) : '"inspector": ' + format({ capturePresets: presets }, 1);
    const rest = source.slice(offset);
    next = source.slice(0, offset) + (indent ? eol + indent.repeat(level) : '') + prop + (/^\s*}/.test(rest) ? '' : ',') + rest;
  }
  if (!isDeepStrictEqual(JSON.parse(next), raw)) throw Error('Ambiguous capture preset configuration.');
  return next;
}

function editPresets(root: string, source: string, raw: Record<string, unknown>, edits: Edit[]) {
  const inspector = (raw.inspector ??= {}) as Record<string, unknown>;
  const presets = (inspector.capturePresets ??= []) as Record<string, unknown>[];
  const commands: string[] = [];
  const seen = new Set<string>();
  for (const { id, find, text } of edits) {
    const patch: unknown = JSON.parse(text, (_, value: unknown) => {
      if (typeof value === 'string' && unsafeField.test(value)) throw Error('Unsafe capture preset text.');
      return value;
    });
    if (find || seen.has(id) || !isPlainObject(patch) || Object.keys(patch).some(k =>
      !['label', 'description', 'command', 'domains', 'timeoutMs', 'review'].includes(k))) throw Error('Unsupported capture preset edit.');
    seen.add(id);
    const index = presets.findIndex(p => p.id === id);
    const changed: Record<string, unknown> = { ...presets[index], id, ...patch };
    if (isDeepStrictEqual(changed, presets[index])) continue;
    presets[index < 0 ? presets.length : index] = changed;
    const parsed = parseConfig(raw).inspector!.capturePresets!.find(p => p.id === id)!;
    // Reject normalized, unknown or ignored fields, including nested review properties.
    if (Object.entries(patch).some(([k, v]) => !isDeepStrictEqual(v, parsed[k as keyof typeof parsed])) ||
        unsafeField.test(String(changed.command)) || parsed.command.length > 2048) {
      throw Error('Invalid capture preset fields or unsafe command text.');
    }
    for (const view of parsed.review?.views ?? []) {
      checkedParts(view.output);
      const path = safeFile(root, view.target);
      if (!path) throw Error('Missing visual review target.');
      validateSafeRasterImageFile(path);
    }
    commands.push(id + ': ' + parsed.command);
  }
  return { commands, after: commands.length ? renderConfig(source, raw, presets) : source };
}

/** Translate a read-only inspector proposal into an exact, reviewable plan. No writes or commands. */
export function materializeQualityDraft(repoRoot: string, edits: unknown): { files: DraftFile[]; commands: string[]; warnings: string[] } {
  if (!Array.isArray(edits) || !edits.length || edits.length > 24) throw Error('Expected 1–24 quality edits.');
  const root = normalizeWinPath(repoRoot);
  if (!lstatSync(root).isDirectory()) throw Error('Unsafe project root.');
  const source = readSource(root, CONFIG_FILE_NAME);
  const raw = JSON.parse(source ?? '{}') as Record<string, unknown>;
  const config = parseConfig(raw);
  const ontology = resolveOntologyConfig(config.rules);
  const rubric = resolveRubricConfig(config.e2e?.criteria);
  const documents = new Map<string, DraftFile>();
  const captures: Edit[] = [];
  for (const item of edits) {
    const edit = checkEdit(item);
    if (edit.area === 'capture') { captures.push(edit); continue; }
    const dir = edit.area === 'ontology' ? ontology.dir : edit.area === 'rubric' ? rubric.dir : '';
    if (dir && !['docs', 'documents'].some(base => dir === base + (edit.area === 'ontology' ? '/ontology' : '/rubrics'))) {
      throw Error('Unsupported catalog location.');
    }
    const path = dir ? dir + '/' + edit.id + '.md' : 'ESSENTIAL.md';
    let file = documents.get(path);
    if (!file) {
      const before = readSource(root, path);
      file = { path, before, after: before ?? '' };
      documents.set(path, file);
    }
    file.after = editMarkdown(file.after, edit);
  }
  const files = [...documents.values()].filter(f => f.after !== f.before);
  const warnings = checkBindings(root, files, ontology, rubric);
  let commands: string[] = [];
  if (captures.length) {
    if (source === null) throw Error('Capture proposals require existing project settings.');
    const plan = editPresets(root, source, raw, captures);
    commands = plan.commands;
    if (commands.length) files.push({ path: CONFIG_FILE_NAME, before: source, after: plan.after });
  }
  if (!files.length || Buffer.byteLength(JSON.stringify({ files, commands })) > limit) throw Error('Empty or oversized quality proposal.');
  return { files, commands, warnings };
}
