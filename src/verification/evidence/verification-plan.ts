import { replaceArray } from '../../governance/scope/json-array.js';
import { isDeepStrictEqual } from 'node:util';
import { assertSafeEvidenceGlob, isPlainObject, parseConfig } from '../../config.js';
import type { CrucibleConfig } from '../../types.js';
import { matchingReviewPresets } from '../visual/visual-review.js';
import { isBuildVerifyCommandName, resolvePromotedFullVerifySteps } from './verifier.js';
import { matchesVerification } from './verification-selection.js';

type Trigger = { name: string; field: 'whenChanged' | 'skipWhenOnly' | 'changedGlobs'; paths: string[] };

function catalog(config: CrucibleConfig) {
  const result: Trigger[] = [];
  for (const { name, whenChanged, skipWhenOnly } of config.verifyCommands ?? []) {
    result.push({ name, field: 'whenChanged', paths: [...(whenChanged ?? [])] });
    if (!isBuildVerifyCommandName(name)) result.push({ name, field: 'skipWhenOnly', paths: [...(skipWhenOnly ?? [])] });
  }
  for (const preset of config.inspector?.capturePresets ?? []) {
    if (preset.review) result.push({ name: preset.id, field: 'changedGlobs', paths: [...preset.review.changedGlobs] });
  }
  return result;
}

function relativePath(raw: unknown, glob: boolean) {
  if (typeof raw !== 'string' || raw.length > 512 || /[:<>"|\p{Cc}\p{Cs}\p{Bidi_Control}]/u.test(raw)) throw Error('相対パスが不正です。');
  const path = raw.trim().replace(/\\/g, '/').replace(/^(?:\.\/)+/, '');
  if ((!glob && /[*?]/.test(path)) || assertSafeEvidenceGlob(path, 'trigger') !== path ||
      path.split('/').some(p => /[. ]$|^\.(git|crucible-runtime)$/i.test(p))) throw Error('対象パスを確認してください。');
  return path;
}

// Preview a fresh run. Retain all matching presets so a conflicting selection is visible.
function select(config: CrucibleConfig, files: string[]) {
  const promoted = new Set(resolvePromotedFullVerifySteps({ config, changedFiles: files }));
  const fast: string[] = [], full: string[] = [];
  for (const command of config.verifyCommands ?? []) {
    const promote = promoted.has(command.name);
    if ((command.tier !== 'full' || promote) && matchesVerification(command, files, promote)) fast.push(command.name);
    if (matchesVerification(command, files)) full.push(command.name);
  }
  return { fast, full, visual: matchingReviewPresets(config, files).map(p => p.id) };
}

export function verificationPlan(before: CrucibleConfig, after: CrucibleConfig, files: readonly string[]) {
  if (!Array.isArray(files) || files.length > 32) throw Error('検証対象は 32 ファイル以内で指定してください。');
  const unique = [...new Set(Array.from(files, f => relativePath(f, false)))];
  const groups = unique.map(f => [f]);
  if (unique.length > 1) groups.push(unique);
  return {
    triggers: catalog(after),
    checks: groups.map(files => ({ files, before: select(before, files), after: select(after, files) })),
  };
}

const ambiguous = '対象が存在しないか、設定が重複しています。';

export function editVerificationTrigger(source: string, edit: unknown): string {
  if (!isPlainObject(edit) || Object.keys(edit).length !== 3 || !['name', 'field', 'paths'].every(k => Object.hasOwn(edit, k)) ||
      !Array.isArray(edit.paths) || edit.paths.length > 256) throw Error('検証条件の入力が不正です。');
  const paths = Array.from(edit.paths, p => relativePath(p, true));
  if (new Set(paths).size !== paths.length) throw Error('検証条件のパスが重複しています。');
  const raw = JSON.parse(source.replace(/^\uFEFF/, ''));
  const config = parseConfig(raw);
  const matches = catalog(config).filter(t => t.name === edit.name && t.field === edit.field);
  if (matches.length !== 1) throw Error(ambiguous);
  const { name, field, paths: previous } = matches[0]!;
  if (field === 'changedGlobs' && !paths.length) throw Error('画像レビューの条件は空にできません。');
  if (isDeepStrictEqual(paths, previous)) return source;
  const route = field === 'changedGlobs'
    ? ['inspector', 'capturePresets', config.inspector!.capturePresets!.findIndex(p => p.id === name), 'review']
    : ['verifyCommands', config.verifyCommands!.findIndex(c => c.name === name)];
  const output = replaceArray(source, route, field, paths);
  const target = route.reduce((object, key) => object[key], raw);
  if (paths.length) target[field] = paths;
  else delete target[field];
  const candidate = JSON.parse(output.replace(/^\uFEFF/, ''));
  if (!isDeepStrictEqual(candidate, raw)) throw Error('検証条件以外の変更を検出しました。');
  parseConfig(candidate);
  return output;
}
