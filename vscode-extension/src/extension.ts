import { answerPdmRequest, confirmInspectionInput } from './orchestration/pdm-requests.js';
import { reviewPmHistory } from './orchestration/pm-history.js';
import { openMaintenanceSession } from './worktree/maintenance-view.js';
import { reviewRestore } from './worktree/restore-view.js';
import { reviewQualityChange } from './quality/quality-change-view.js';
import { execCli } from './shared/exec-cli.js';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as path from 'node:path';
import { startMonitorSampler } from './monitor/monitor-sampler.js';
import { CHAT_VIEW_ID, ChatViewProvider, type ChatViewDeps } from './chat/chat-view.js';
import { resolveCostReportFilePath, resolveOverviewFilePath, resolveWorkspacePaths, RUNTIME_STATE_DB_REL_PATH } from './shared/project-paths.js';
import type { ExtensionContext, VscodeApi } from './shared/vscode-api.js';

import { resolveCliPath } from './chat/chat-runner.js';
export { resolveNodeCliArgs } from './chat/chat-runner.js';

const activeChatProviders = new Set<ChatViewProvider>();
const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const BASE_WATCH_GLOBS = ['**/overview.md', '**/.crucible-runtime/overview.md', '**/crucible.config.json', '**/.crucible-runtime/status/*.json'] as const;
const PHASE_ICONS: Record<string, string> = {
  WORKER_RUNNING: '$(sync~spin)', VERIFIED_READY: '$(pass-filled)', REVIEW_PASSED: '$(pass-filled)',
  VERIFY_FAILED: '$(warning)', REVIEW_RUNNING: '$(beaker)', REVIEW_ACTION_NEEDED: '$(error)',
};

export function isValidSlug(raw: string): boolean { return SLUG_RE.test(raw); }

export function parseOverviewLoc(markdown: string): string | null {
  const match = /(\d+)(?:\s*\/\s*(\d+))?\s*LOC/i.exec(markdown);
  return match ? (match[2] ? `${match[1]}/${match[2]} LOC` : `${match[1]} LOC`) : null;
}

function listSlugs(dir: string, dirOnly: boolean): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
    if (dirOnly ? !d.isDirectory() : !d.isFile() || !d.name.endsWith('.md')) return [];
    const slug = dirOnly ? d.name : d.name.slice(0, -3);
    return isValidSlug(slug) ? [slug] : [];
  }).sort();
}

export const listWorktreeSlugs = (repoRoot: string): string[] => listSlugs(path.join(repoRoot, '.crucible-runtime', 'worktrees'), true);

export function computeWorkspaceStatus(repoRoot: string): { initialized: boolean; text: string; tooltip: string; activeSlugs: string[] } {
  const overviewPath = resolveOverviewFilePath(repoRoot);
  const hasOverview = fs.existsSync(overviewPath);
  const hasStateDb = fs.existsSync(path.join(repoRoot, RUNTIME_STATE_DB_REL_PATH));
  if (!fs.existsSync(path.join(repoRoot, 'crucible.config.json')) && !hasStateDb && !hasOverview) {
    return { initialized: false, text: '$(flame) Crucible: Init', tooltip: 'Click to initialize Crucible in this workspace', activeSlugs: [] };
  }
  const loc = hasOverview ? parseOverviewLoc(fs.readFileSync(overviewPath, 'utf8')) : null;
  const statusDir = path.join(repoRoot, '.crucible-runtime', 'status');
  const statusMap = new Map<string, { phase: string; updatedAt: string }>();
  if (fs.existsSync(statusDir)) {
    for (const file of fs.readdirSync(statusDir).filter((f) => f.endsWith('.json'))) {
      try {
        const data = JSON.parse(fs.readFileSync(path.join(statusDir, file), 'utf8')) as { slug?: unknown; phase?: unknown; updatedAt?: unknown };
        if (typeof data.slug === 'string' && isValidSlug(data.slug) && typeof data.phase === 'string') {
          statusMap.set(data.slug, { phase: data.phase, updatedAt: typeof data.updatedAt === 'string' ? data.updatedAt : '' });
        }
      } catch { /* ignore malformed status */ }
    }
  }
  const activeSlugs = Array.from(new Set([...listWorktreeSlugs(repoRoot), ...statusMap.keys()])).sort();
  if (activeSlugs.length === 0) {
    return { initialized: true, text: `$(check) Crucible: Idle${loc ? ` (${loc})` : ''}`, tooltip: `Crucible ready${loc ? ` | ${loc}` : ''}`, activeSlugs: [] };
  }
  const primary = [...activeSlugs].sort((a, b) => (statusMap.get(b)?.updatedAt ?? '').localeCompare(statusMap.get(a)?.updatedAt ?? '') || a.localeCompare(b))[0]!;
  const phase = statusMap.get(primary)?.phase ?? 'STARTED';
  const icon = PHASE_ICONS[phase] ?? '$(edit)';
  const extra = activeSlugs.length > 1 ? ` +${activeSlugs.length - 1}` : '';
  const multi = activeSlugs.length > 1 ? ` | ${activeSlugs.length} active (${activeSlugs.join(', ')})` : '';
  return { initialized: true, text: `${icon} Crucible: ${primary} (${phase})${extra}`, tooltip: `Crucible: ${primary} (${phase})${multi}${loc ? ` | ${loc}` : ''}`, activeSlugs };
}

export function buildTerminalCommand(subcommand: string, args: string[], cliPath?: string): string {
  if (!/^[a-z][a-z0-9-]*$/.test(subcommand)) throw new Error(`Invalid subcommand: ${subcommand}`);
  for (const arg of args) { if (!/^[a-zA-Z0-9._:=,-]+$/.test(arg)) throw new Error(`Unsafe command argument: ${arg}`); }
  const cli = cliPath?.trim();
  if (cli && /[\r\n\0"`$&|;<>]/.test(cli)) throw new Error('Unsafe crucible.cliPath value.');
  return [cli ? `node "${cli}"` : 'crucible', subcommand, ...args].join(' ');
}

export function activateWithApi(
  context: ExtensionContext,
  vscode: VscodeApi,
  opts?: { chatDeps?: ChatViewDeps },
): { refresh: () => void } {
  const statusItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
  statusItem.command = 'crucible.openChat';
  context.subscriptions.push(statusItem);
  const getRoot = (): string | undefined => vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  const getCliPath = (): string | undefined => resolveCliPath(vscode.workspace.getConfiguration('crucible').get<string>('cliPath'));
  if (process.platform === 'win32') {
    context.subscriptions.push(startMonitorSampler(
      () => vscode.workspace.isTrusted ? getRoot() : undefined,
      async root => JSON.parse(await execCli(['queue', 'monitor-sample', '--repo', root, '--json'], root, getCliPath(), 12_000)).state,
    ));
  }

  const refresh = (): void => {
    const root = getRoot();
    const st = root ? computeWorkspaceStatus(root) : { text: '$(flame) Crucible', tooltip: 'Open a workspace folder to use Crucible' };
    statusItem.text = st.text;
    statusItem.tooltip = st.tooltip;
    statusItem.show();
  };

  const runInTerminal = (root: string, subcommand: string, args: string[], slug?: string): void => {
    const name = slug ? `Crucible: ${slug}` : 'Crucible';
    const term = vscode.window.terminals.find((t) => t.name === name && t.exitStatus === undefined) ?? vscode.window.createTerminal({ name, cwd: root });
    term.show(true);
    term.sendText(buildTerminalCommand(subcommand, args, getCliPath()), true);
  };
  const openMarkdownPreview = async (filePath: string, hintCmd: string): Promise<void> => {
    if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
      void vscode.window.showWarningMessage(`${path.basename(filePath)} not found. Run "${hintCmd}" to generate it.`);
      return;
    }
    await vscode.commands.executeCommand('markdown.showPreviewToSide', vscode.Uri.file(filePath));
  };

  const reg = (id: string, fn: (root: string, arg?: unknown) => unknown): void => {
    context.subscriptions.push(vscode.commands.registerCommand(id, async (arg?: unknown) => {
      const root = getRoot();
      if (!root) { void vscode.window.showWarningMessage('Open a workspace folder before running Crucible commands.'); return; }
      try { await fn(root, arg); } catch (err) { void vscode.window.showErrorMessage(`Crucible command failed: ${err instanceof Error ? err.message : String(err)}`); }
    }));
  };

  const chatProvider = new ChatViewProvider(vscode, { scopeCli: execCli, decisionState: context.workspaceState, ...opts?.chatDeps });
  activeChatProviders.add(chatProvider);
  context.subscriptions.push({ dispose: () => { activeChatProviders.delete(chatProvider); chatProvider.dispose(); } });
  const viewReg = vscode.window.registerWebviewViewProvider?.(CHAT_VIEW_ID, chatProvider, { webviewOptions: { retainContextWhenHidden: true } });
  if (viewReg) context.subscriptions.push(viewReg);
  context.subscriptions.push(vscode.commands.registerCommand('crucible.openChat', () => vscode.commands.executeCommand(`${CHAT_VIEW_ID}.focus`)));
  context.subscriptions.push(vscode.commands.registerCommand('crucible.openExecutionFlow', () => chatProvider.openExecutionFlowPanel()));

  const maintenance = async (root: string, verification: boolean) => {
    const cli = getCliPath();
    const valid = () => vscode.workspace.isTrusted === true && root === getRoot() && cli === getCliPath();
    const panel = await openMaintenanceSession(vscode, context.secrets, root, valid,
      (args, key) => execCli(args, root, cli, 0, key), { verification });
    context.subscriptions.push(panel);
  };
  reg('crucible.maintenanceSession', root => maintenance(root, false));
  reg('crucible.maintainVerification', root => maintenance(root, true));

  reg('crucible.answerPdmRequest', (root, arg) => {
    const cli = getCliPath();
    const session = chatProvider.maintenanceSession(root);
    const valid = () => vscode.workspace.isTrusted === true && root === getRoot() && cli === getCliPath()
      && session === chatProvider.maintenanceSession(root);
    const run = (args: string[], input?: string) => execCli(args, root, cli, 0, undefined, input);
    if (typeof arg === 'string') return answerPdmRequest(vscode, root, session, run, valid, arg);
    return arg ? confirmInspectionInput(vscode, root, session, run, valid, arg)
      : answerPdmRequest(vscode, root, session, run, valid);
  });

  reg('crucible.reviewPmHistory', root => {
    const cli = getCliPath();
    const valid = () => vscode.workspace.isTrusted === true && root === getRoot() && cli === getCliPath();
    return reviewPmHistory(vscode, root, args => execCli(args, root, cli), valid);
  });

  reg('crucible.reviewRestore', async (root, ref) => {
    const cli = getCliPath();
    const sid = chatProvider.maintenanceSession(root);
    if (!sid || (ref !== undefined && ref !== sid)) throw Error('Wait for the response to finish in the original chat, then review the request.');
    const restored = await reviewRestore(vscode, root, sid, args => execCli(args, root, cli),
      () => Boolean(vscode.workspace.isTrusted && root === getRoot() && cli === getCliPath() &&
        sid === chatProvider.maintenanceSession(root)));
    if (restored && root === getRoot()) chatProvider.afterRestore(root, sid);
  });

  reg('crucible.reviewQualityChange', async (root, ref) => {
    const cli = getCliPath();
    const sid = chatProvider.maintenanceSession(root);
    if (!sid) throw Error('Open the original chat and review the request when the response is complete.');
    const valid = () => Boolean(vscode.workspace.isTrusted && root === getRoot() &&
      cli === getCliPath() && sid === chatProvider.maintenanceSession(root));
    await reviewQualityChange(vscode, root, sid, args => execCli(args, root, cli), valid, ref);
  });

  reg('crucible.approveEnvironment', async root => {
    if (!vscode.workspace.isTrusted) throw new Error('Run this command in a trusted workspace.');
    const cli = getCliPath();
    const run = (...args: string[]) => execCli(['environment', ...args], root, cli);
    const names = JSON.parse(await run('list')) as string[];
    if (!names.length) {
      await vscode.window.showInformationMessage('No environment.profiles entry in crucible.config.json.');
      return;
    }
    const choice = await vscode.window.showQuickPick(names.map(label => ({ label })), { title: 'Approve an environment profile' });
    if (!choice) return;
    const name = choice.label;
    const { plan, digest, approved } = JSON.parse(await run('plan', name));
    if (approved) { await vscode.window.showInformationMessage(name + ' is already approved.'); return; }
    const action = 'Approve configuration';
    const reply = await vscode.window.showWarningMessage('Allow environment setup in this repository and its worktrees?', {
      modal: true, detail: 'Build steps also run code with your user privileges. Only approve code you trust.\n' + JSON.stringify(plan, null, 2),
    }, action);
    if (reply !== action || root !== getRoot() || !vscode.workspace.isTrusted) return;
    await run('approve', name, digest);
    await vscode.window.showInformationMessage(name + ' approved. The change takes effect on the next applicable operation.');
  });

  reg('crucible.openCost', (root) => openMarkdownPreview(resolveCostReportFilePath(root), 'crucible cost'));
  reg('crucible.init', async (root) => {
    await execCli(['init', '--repo', root], root, getCliPath());
    refresh();
    await vscode.commands.executeCommand('markdown.showPreviewToSide', vscode.Uri.file(resolveOverviewFilePath(root)));
    void vscode.window.showInformationMessage('Crucible initialized. Commit scaffolded files on main before your first Merge.');
  });
  reg('crucible.diagnose', (root) => runInTerminal(root, 'diagnose', []));

  const initialRoot = getRoot();
  const initialSpecsDir = initialRoot ? resolveWorkspacePaths(initialRoot).specsDir : 'specs';
  for (const glob of [...BASE_WATCH_GLOBS, `**/${initialSpecsDir}/*.md`]) {
    const watcher = vscode.workspace.createFileSystemWatcher(glob);
    context.subscriptions.push(watcher, watcher.onDidCreate(refresh), watcher.onDidChange(refresh), watcher.onDidDelete(refresh));
  }
  refresh();
  return { refresh };
}

export function activate(context: ExtensionContext): { refresh: () => void } {
  return activateWithApi(context, createRequire(__filename)('vscode') as VscodeApi);
}

export function deactivate(): void {
  for (const p of [...activeChatProviders]) { activeChatProviders.delete(p); try { p.dispose(); } catch { /* ignore */ } }
}
