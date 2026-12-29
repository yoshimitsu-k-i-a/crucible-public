import { randomBytes } from 'node:crypto';
import { copyFileSync, constants, lstatSync, mkdirSync, realpathSync, symlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { assertSafeRelPath, CONFIG_FILE_NAME, DEFAULT_CONFIG, loadConfig, parseConfig } from '../../config.js';
import { withVerifyLock } from '../../execution/worktree/worktree-locks.js';
import { verifyWorkspace } from '../../verification/evidence/verifier.js';
import { resolveRubricConfig } from '../../verification/review/rubric-catalog.js';
import { auditOntologyCatalog, resolveOntologyConfig } from '../ontology/ontology-catalog.js';
import type { CrucibleConfig } from '../../types.js';
import { createMaintenanceTree, maintenanceDirectory, removeMaintenanceTree, checkedMaintenancePath, maintenanceGit, type MaintenanceTarget } from './maintenance-git.js';

// Dependency setup is based exclusively on the trusted checkout. A proposed
// junction, command or copy rule must never authorize its own execution.
function checkedPath(root: string, raw: string, directory: boolean) {
  const parts = assertSafeRelPath(raw).split('/');
  for (const part of parts) {
    if (/[:*?"<>|]|[. ]$|^\.(git|crucible-runtime)$/i.test(part)) throw Error('Unsafe maintenance dependency');
  }
  return checkedMaintenancePath(root, parts.join('/'), directory);
}

function prepareDependencies(root: string, directory: string, config: CrucibleConfig) {
  function link(folder: string, target: string) {
    if (dirname(folder) !== '.') checkedPath(directory, dirname(folder), true);
    if (assertSafeRelPath(folder) !== folder) throw Error('Unsafe junction');
    const to = join(directory, folder);
    const stat = lstatSync(to, { throwIfNoEntry: false });
    if (stat?.isSymbolicLink() && realpathSync(to) === realpathSync(target)) return;
    if (stat) throw Error('保守用リンクの作成先に別のファイルがあります ' + folder);
    checkedPath(directory, folder, true);
    mkdirSync(dirname(to), { recursive: true });
    symlinkSync(target, to, process.platform === 'win32' ? 'junction' : 'dir');
  }
  const modules = checkedPath(root, 'node_modules', true);
  if (lstatSync(modules, { throwIfNoEntry: false })) link('node_modules', modules);
  for (const j of config.worktree?.junctions ?? []) {
    const target = checkedPath(directory, j.target, true);
    if (lstatSync(target, { throwIfNoEntry: false })) link(j.link, target);
  }
  for (const { from, to } of config.worktree?.copyIfMissing ?? []) {
    const file = checkedPath(directory, to, false);
    if (lstatSync(file, { throwIfNoEntry: false })) continue;
    const src = checkedPath(root, from, false);
    if (!lstatSync(src, { throwIfNoEntry: false })) continue;
    mkdirSync(dirname(file), { recursive: true });
    copyFileSync(src, file, constants.COPYFILE_EXCL);
  }
}

// An untracked local config or a concurrent edit must not select the reviewer
// or supply the verification commands for a previously approved base.
function baselineJson(t: MaintenanceTarget, file: string) {
  const entry = maintenanceGit(t.root, ['ls-tree', t.base, '--', file]);
  if (!entry) return undefined;
  if (!/^100(?:644|755) blob /.test(entry)) throw Error('通常ファイルが必要です ' + file);
  return JSON.parse(maintenanceGit(t.root, ['show', t.base + ':' + file]));
}

export function maintenanceConfig(t: MaintenanceTarget): CrucibleConfig {
  const raw: unknown = baselineJson(t, CONFIG_FILE_NAME);
  return raw === undefined ? structuredClone(DEFAULT_CONFIG) : parseConfig(raw);
}

type Extra = { name: string; command: string };

export function additionalChecks(directory: string, config: CrucibleConfig): Extra[] {
  checkedPath(directory, CONFIG_FILE_NAME, false);
  const candidate = loadConfig(directory);
  const seen = new Set<string>();
  const extra: Extra[] = [];
  for (const { name, command } of candidate.verifyCommands ?? []) {
    if (seen.has(name)) throw Error('検証名が重複しています。' + name);
    seen.add(name);
    if (config.verifyCommands?.some(c => c.name === name && c.command === command)) continue;
    if (/[\x00-\x1f\x7f\p{Bidi_Control}\u2028\u2029]/u.test(name + command)) throw Error('追加検証の名前またはコマンドに制御文字があります。');
    extra.push({ name, command });
  }
  return extra;
}

export async function verifyMaintenance(t: MaintenanceTarget, directory: string, config: CrucibleConfig, files: string[], extra: Extra[] = []) {
  checkedPath(directory, CONFIG_FILE_NAME, false);
  const candidate = loadConfig(directory);
  checkedPath(directory, resolveOntologyConfig(candidate.rules).dir, true);
  checkedPath(directory, resolveRubricConfig(candidate.e2e?.criteria).dir, true);
  const audit = auditOntologyCatalog({
    repoRoot: directory, paths: candidate,
    ...(candidate.rules ? { config: candidate.rules } : {}),
    ...(candidate.e2e?.criteria ? { rubricConfig: candidate.e2e.criteria } : {}),
  });
  if (audit.errors.length) throw Error(audit.errors.map(e => e.message).join('\n'));
  prepareDependencies(t.root, directory, config);

  // A full maintenance check includes even steps whose old triggers would
  // otherwise skip a change to the triggers themselves.
  let commands = config.verifyCommands?.map(({ whenChanged, skipWhenOnly, ...step }) => step);
  if (!commands) {
    const scripts = baselineJson(t, 'package.json')?.scripts;
    commands = ['build', 'typecheck', 'test'].filter(name => scripts?.[name]).map(name => ({ name, command: 'npm run ' + name }));
  }
  if (!commands.length) throw Error('実行できる検証コマンドがありません。');
  async function run(steps: Extra[]) {
    const result = await verifyWorkspace(directory, { ...config, verifyCommands: steps }, {
      tier: 'full', fullScope: true, baseRef: t.base, changedFiles: files,
      environmentOwner: { root: t.root, slug: t.id },
      withStepLock: (lockGroup, run, options) => withVerifyLock(t.root, run, { lockGroup, worktreePath: directory, ...options }),
    });
    const failed = result.steps.filter(s => !s.passed);
    if (!result.passed || !steps.every(c => result.steps.some(s => s.step === c.name && s.passed && !s.skipped))) {
      throw Error('検証失敗 ' + failed.map(s => s.step + ' ' + s.detail).join('\n'));
    }
  }
  await run(commands);
  if (extra.length) await run(extra);
  const added = extra.length ? ' / 追加検証合格 ' + extra.map(c => c.name).join(', ') : '';
  return '検証合格 ' + commands.map(c => c.name).join(', ') + added + ' / オントロジー警告 ' + audit.warnings.length;
}

// Diagnostic only. Never use the baseline result as candidate verification or approval.
export async function compareMaintenanceStep(t: MaintenanceTarget, config: CrucibleConfig, step: string) {
  const commands = config.verifyCommands?.filter(c => c.name === step);
  if (commands?.length !== 1) throw Error('開始時の設定に一意の検証コマンドがありません。');
  const { whenChanged, skipWhenOnly, ...command } = commands[0]!;
  const temp = { root: t.root, base: t.base, paths: [CONFIG_FILE_NAME], id: 'ms_' + randomBytes(16).toString('hex') };
  createMaintenanceTree(temp);
  try {
    const directory = maintenanceDirectory(temp);
    prepareDependencies(t.root, directory, config);
    const result = await verifyWorkspace(directory, { ...config, verifyCommands: [command] }, {
      tier: 'full', fullScope: true, baseRef: t.base, changedFiles: [],
      environmentOwner: { root: t.root, slug: temp.id },
      withStepLock: (lockGroup, run, options) => withVerifyLock(t.root, run, { lockGroup, worktreePath: directory, ...options }),
    });
    const found = result.steps.find(s => s.step === step && !s.skipped);
    if (!found) throw Error('開始時の検証を実行できませんでした。');
    return '開始時の main で' + (found.passed ? '合格' : '同じ検証項目が失敗') + '　' + step +
      '\n単独実行の結果です。原因の一致はログで確認してください。\n' + found.detail.slice(0,4000);
  } finally {
    removeMaintenanceTree(temp);
  }
}
