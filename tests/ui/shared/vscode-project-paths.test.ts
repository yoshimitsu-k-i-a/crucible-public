import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parseSlashCommand, startSlashCommand } from '../../../vscode-extension/src/chat/chat-runner.js';
import { buildConsultationPrompt, createSession } from '../../../vscode-extension/src/chat/chat-store.js';
import { activateWithApi } from '../../../vscode-extension/src/extension.js';
import {
  resolveCostReportFilePath,
  resolveOverviewFilePath,
  resolveWorkspacePaths,
  RUNTIME_COST_REPORT_REL_PATH,
  RUNTIME_OVERVIEW_REL_PATH,
  RUNTIME_STATE_DB_REL_PATH,
} from '../../../vscode-extension/src/shared/project-paths.js';
import type {
  Disposable,
  ExtensionContext,
  FileSystemWatcher,
  QuickPickItem,
  StatusBarItem,
  Terminal,
  Uri,
  VscodeApi,
} from '../../../vscode-extension/src/shared/vscode-api.js';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'crucible-vsc-paths-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

function createMockVscode(workspaceRoot: string | undefined): {
  vscode: VscodeApi;
  context: ExtensionContext;
  watchers: string[];
  openedDocs: string[];
  warningMessages: string[];
  terminals: Array<{ name: string; sent: string[] }>;
  registered: Map<string, (...args: unknown[]) => unknown>;
  quickPickQueue: Array<string | undefined>;
  inputBoxQueue: Array<string | undefined>;
} {
  const watchers: string[] = [];
  const openedDocs: string[] = [];
  const warningMessages: string[] = [];
  const terminals: Array<{ name: string; sent: string[] }> = [];
  const registered = new Map<string, (...args: unknown[]) => unknown>();
  const quickPickQueue: Array<string | undefined> = [];
  const inputBoxQueue: Array<string | undefined> = [];

  const vscode: VscodeApi = {
    StatusBarAlignment: { Left: 1, Right: 2 },
    Uri: { file: (fsPath: string): Uri => ({ fsPath }) },
    window: {
      terminals: [] as Terminal[],
      createStatusBarItem: (): StatusBarItem => ({
        text: '',
        show() {},
        dispose() {},
      }),
      createTerminal: (options): Terminal => {
        const termEntry = { name: options.name, sent: [] as string[] };
        terminals.push(termEntry);
        return {
          name: options.name,
          show() {},
          sendText(text) { termEntry.sent.push(text); },
        };
      },
      showQuickPick: async <T extends QuickPickItem>(items: readonly T[]) => {
        const next = quickPickQueue.shift();
        if (next === undefined) return items[0];
        return items.find((item) => item.label === next);
      },
      showInputBox: async () => inputBoxQueue.shift(),
      showInformationMessage: async () => undefined,
      showWarningMessage: async (msg) => {
        warningMessages.push(msg);
        return undefined;
      },
      showErrorMessage: async () => undefined,
      showTextDocument: async (uri) => {
        openedDocs.push(uri.fsPath);
      },
    },
    workspace: {
      workspaceFolders: workspaceRoot ? [{ uri: { fsPath: workspaceRoot }, name: path.basename(workspaceRoot) }] : undefined,
      getConfiguration: () => ({
        get: <T>(_key: string, defaultValue?: T): T | undefined => defaultValue,
      }),
      createFileSystemWatcher: (globPattern): FileSystemWatcher => {
        watchers.push(globPattern);
        const mkSub = (): Disposable => ({ dispose() {} });
        return {
          dispose() {},
          onDidCreate: mkSub,
          onDidChange: mkSub,
          onDidDelete: mkSub,
        };
      },
    },
    commands: {
      registerCommand: (id, cb) => {
        registered.set(id, cb);
        return { dispose() { registered.delete(id); } };
      },
      executeCommand: async <T = unknown>() => undefined as T,
    },
  };

  return {
    vscode,
    context: { subscriptions: [] },
    watchers,
    openedDocs,
    warningMessages,
    terminals,
    registered,
    quickPickQueue,
    inputBoxQueue,
  };
}

describe('resolveWorkspacePaths', () => {
  it('returns default paths for empty workspaces and empty repoRoot', () => {
    const empty = makeTempDir('crucible-empty-');
    const expected = {
      specsDir: 'specs',
      docsDir: 'docs',
      srcDir: 'src',
      testsDir: 'tests',
      trialsDir: 'docs/trials',
      discardsDir: 'docs/discards',
      usageLedgerRel: 'docs/usage.jsonl',
      costReportRel: 'docs/cost-report.md',
      runtimeOverviewRel: '.crucible-runtime/overview.md',
      runtimeCostReportRel: '.crucible-runtime/cost-report.md',
      srcRoots: ['src'],
    };
    expect(resolveWorkspacePaths(empty)).toEqual(expected);
    expect(resolveWorkspacePaths('')).toEqual(expected);
  });

  it('auto-detects full-name directories and lets short names win when both exist', () => {
    const fullRepo = makeTempDir('crucible-full-names-');
    for (const dir of ['specifications', 'documentation', 'source', 'test']) {
      fs.mkdirSync(path.join(fullRepo, dir), { recursive: true });
    }
    expect(resolveWorkspacePaths(fullRepo)).toEqual({
      specsDir: 'specifications',
      docsDir: 'documentation',
      srcDir: 'source',
      testsDir: 'test',
      trialsDir: 'documentation/trials',
      discardsDir: 'documentation/discards',
      usageLedgerRel: 'documentation/usage.jsonl',
      costReportRel: 'documentation/cost-report.md',
      runtimeOverviewRel: '.crucible-runtime/overview.md',
      runtimeCostReportRel: '.crucible-runtime/cost-report.md',
      srcRoots: ['source'],
    });

    // Adding short names causes short names to win over full names
    for (const dir of ['specs', 'docs', 'src', 'tests']) {
      fs.mkdirSync(path.join(fullRepo, dir), { recursive: true });
    }
    expect(resolveWorkspacePaths(fullRepo)).toEqual({
      specsDir: 'specs',
      docsDir: 'docs',
      srcDir: 'src',
      testsDir: 'tests',
      trialsDir: 'docs/trials',
      discardsDir: 'docs/discards',
      usageLedgerRel: 'docs/usage.jsonl',
      costReportRel: 'docs/cost-report.md',
      runtimeOverviewRel: '.crucible-runtime/overview.md',
      runtimeCostReportRel: '.crucible-runtime/cost-report.md',
      srcRoots: ['src'],
    });

    // A regular file named `specs` does not shadow an existing `specifications/` directory
    const fileRepo = makeTempDir('crucible-file-shadow-');
    fs.writeFileSync(path.join(fileRepo, 'specs'), 'not a directory', 'utf8');
    fs.mkdirSync(path.join(fileRepo, 'specifications'), { recursive: true });
    expect(resolveWorkspacePaths(fileRepo).specsDir).toBe('specifications');
  });

  it('applies explicit paths and loc.roots precedence and normalizes separators', () => {
    const locRepo = makeTempDir('crucible-loc-roots-');
    fs.mkdirSync(path.join(locRepo, 'source'), { recursive: true });
    fs.writeFileSync(
      path.join(locRepo, 'crucible.config.json'),
      JSON.stringify({
        loc: { roots: ['packages\\core\\src\\', 'packages/cli/src', 'packages/core/src'] },
      }),
      'utf8',
    );
    expect(resolveWorkspacePaths(locRepo)).toMatchObject({
      srcDir: 'packages/core/src',
      srcRoots: ['packages/core/src', 'packages/cli/src'],
    });

    // Explicit paths.src takes precedence over loc.roots[0] for srcDir, while keeping loc.roots for srcRoots
    const explicitRepo = makeTempDir('crucible-explicit-');
    fs.mkdirSync(path.join(explicitRepo, 'specifications'), { recursive: true });
    fs.mkdirSync(path.join(explicitRepo, 'documentation'), { recursive: true });
    fs.writeFileSync(
      path.join(explicitRepo, 'crucible.config.json'),
      JSON.stringify({
        paths: {
          specs: 'docs\\specs\\',
          docs: 'records/docs/',
          src: 'app\\src/',
          tests: 'spec-tests/',
        },
        loc: { roots: ['packages/core/src', 'packages/ui/src'] },
      }),
      'utf8',
    );
    expect(resolveWorkspacePaths(explicitRepo)).toEqual({
      specsDir: 'docs/specs',
      docsDir: 'records/docs',
      srcDir: 'app/src',
      testsDir: 'spec-tests',
      trialsDir: 'records/docs/trials',
      discardsDir: 'records/docs/discards',
      usageLedgerRel: 'records/docs/usage.jsonl',
      costReportRel: 'records/docs/cost-report.md',
      runtimeOverviewRel: '.crucible-runtime/overview.md',
      runtimeCostReportRel: '.crucible-runtime/cost-report.md',
      srcRoots: ['packages/core/src', 'packages/ui/src'],
    });
  });

  it('falls back safely on corrupt JSON, non-object JSON, and unsafe path values without throwing', () => {
    const corruptRepo = makeTempDir('crucible-corrupt-');
    fs.mkdirSync(path.join(corruptRepo, 'specifications'), { recursive: true });
    fs.writeFileSync(path.join(corruptRepo, 'crucible.config.json'), '{not-valid-json', 'utf8');
    expect(resolveWorkspacePaths(corruptRepo).specsDir).toBe('specifications');

    fs.writeFileSync(path.join(corruptRepo, 'crucible.config.json'), '["array"]', 'utf8');
    expect(resolveWorkspacePaths(corruptRepo).specsDir).toBe('specifications');

    fs.writeFileSync(path.join(corruptRepo, 'crucible.config.json'), 'null', 'utf8');
    expect(resolveWorkspacePaths(corruptRepo).specsDir).toBe('specifications');

    const unsafeValues = [
      '',
      '   ',
      'bad\0path',
      '/abs/specs',
      '\\unc\\share',
      'C:\\abs\\specs',
      'D:rel\\specs',
      '.',
      './specs',
      '..',
      '../escape',
      'a/../b',
      '.git',
      '.git/hooks',
      '.crucible-runtime',
      '.crucible-runtime/specs',
    ];
    for (const bad of unsafeValues) {
      fs.writeFileSync(
        path.join(corruptRepo, 'crucible.config.json'),
        JSON.stringify({
          paths: { specs: bad, docs: bad, src: bad, tests: bad },
          loc: { roots: [bad, 'safe/src'] },
        }),
        'utf8',
      );
      const resolved = resolveWorkspacePaths(corruptRepo);
      expect(resolved.specsDir).toBe('specifications');
      expect(resolved.docsDir).toBe('docs');
      expect(resolved.srcDir).toBe('safe/src');
      expect(resolved.testsDir).toBe('tests');
      expect(resolved.srcRoots).toEqual(['safe/src']);
    }
  });
});

describe('extension entry and file watchers', () => {
  it('watches resolved specsDir and registers only consolidated commands', async () => {
    const fullRepo = makeTempDir('crucible-ext-full-');
    fs.mkdirSync(path.join(fullRepo, 'specifications'), { recursive: true });
    const mockFull = createMockVscode(fullRepo);
    activateWithApi(mockFull.context, mockFull.vscode);
    expect(mockFull.watchers).toEqual([
      '**/overview.md',
      '**/.crucible-runtime/overview.md',
      '**/crucible.config.json',
      '**/.crucible-runtime/status/*.json',
      '**/specifications/*.md',
    ]);
    expect(mockFull.registered.has('crucible.openChat')).toBe(true);
    expect(mockFull.registered.has('crucible.init')).toBe(true);
    expect(mockFull.registered.has('crucible.diagnose')).toBe(true);
    expect(mockFull.registered.has('crucible.openCost')).toBe(true);
    expect(mockFull.registered.has('crucible.newSpec')).toBe(false);
    expect(mockFull.registered.has('crucible.run')).toBe(false);

    const customRepo = makeTempDir('crucible-ext-custom-');
    fs.writeFileSync(
      path.join(customRepo, 'crucible.config.json'),
      JSON.stringify({ paths: { specs: 'docs/specs', docs: 'docs/specs' } }),
      'utf8',
    );
    const mockCustom = createMockVscode(customRepo);
    activateWithApi(mockCustom.context, mockCustom.vscode);
    expect(mockCustom.watchers).toEqual([
      '**/overview.md',
      '**/.crucible-runtime/overview.md',
      '**/crucible.config.json',
      '**/.crucible-runtime/status/*.json',
      '**/docs/specs/*.md',
    ]);
  });
});

describe('slash commands and consultation prompt', () => {
  it('reads /review and /cost outputs from resolved docs directory and reflects specsDir in buildConsultationPrompt', async () => {
    const docRepo = makeTempDir('crucible-slash-doc-');
    fs.mkdirSync(path.join(docRepo, 'documentation', 'trials'), { recursive: true });
    fs.writeFileSync(path.join(docRepo, 'documentation', 'trials', 'feat-a.md'), '# Trial feat-a (documentation)\nPASS\n', 'utf8');
    fs.writeFileSync(path.join(docRepo, 'documentation', 'cost-report.md'), '# Cost Report (documentation)\n', 'utf8');
    const fakeCli = path.join(docRepo, 'fake-cli.cjs');
    fs.writeFileSync(fakeCli, 'console.log(process.argv.slice(2).join(" "));', 'utf8');

    const blindDocOut = await new Promise<string>((resolve, reject) => {
      startSlashCommand({
        repoRoot: docRepo,
        parsed: parseSlashCommand('/review feat-a')!,
        cliPath: fakeCli,
        onDone: resolve,
        onError: (m) => reject(new Error(m)),
      });
    });
    expect(blindDocOut).toContain('# Trial feat-a (documentation)');

    const costDocOut = await new Promise<string>((resolve, reject) => {
      startSlashCommand({
        repoRoot: docRepo,
        parsed: parseSlashCommand('/cost')!,
        cliPath: fakeCli,
        onDone: resolve,
        onError: (m) => reject(new Error(m)),
      });
    });
    expect(costDocOut).toContain('# Cost Report (documentation)');

    const syncDocOut = await new Promise<string>((resolve, reject) => {
      startSlashCommand({
        repoRoot: docRepo,
        parsed: parseSlashCommand('/cost sync --since-hours 12')!,
        cliPath: fakeCli,
        onDone: resolve,
        onError: (m) => reject(new Error(m)),
      });
    });
    expect(syncDocOut).toContain('cost sync --since-hours 12');

    // Custom paths.docs overrides auto-detected documentation/
    const customRepo = makeTempDir('crucible-slash-custom-');
    fs.mkdirSync(path.join(customRepo, 'documentation', 'trials'), { recursive: true });
    fs.mkdirSync(path.join(customRepo, 'records', 'docs', 'trials'), { recursive: true });
    fs.writeFileSync(path.join(customRepo, 'crucible.config.json'), JSON.stringify({ paths: { docs: 'records/docs', specs: 'docs/specs' } }), 'utf8');
    fs.writeFileSync(path.join(customRepo, 'records', 'docs', 'trials', 'feat-b.md'), '# Trial feat-b (custom)\n', 'utf8');
    fs.writeFileSync(path.join(customRepo, 'records', 'docs', 'cost-report.md'), '# Cost Report (custom)\n', 'utf8');
    const customCli = path.join(customRepo, 'fake-cli.cjs');
    fs.writeFileSync(customCli, 'console.log("ok");', 'utf8');

    const blindCustomOut = await new Promise<string>((resolve, reject) => {
      startSlashCommand({
        repoRoot: customRepo,
        parsed: parseSlashCommand('/review feat-b')!,
        cliPath: customCli,
        onDone: resolve,
        onError: (m) => reject(new Error(m)),
      });
    });
    expect(blindCustomOut).toContain('# Trial feat-b (custom)');

    const costCustomOut = await new Promise<string>((resolve, reject) => {
      startSlashCommand({
        repoRoot: customRepo,
        parsed: parseSlashCommand('/cost')!,
        cliPath: customCli,
        onDone: resolve,
        onError: (m) => reject(new Error(m)),
      });
    });
    expect(costCustomOut).toContain('# Cost Report (custom)');

    // Consultation prompts reflect resolved specsDir
    const defaultRepo = makeTempDir('crucible-prompt-default-');
    const sDefault = createSession(defaultRepo, 'Default');
    expect(buildConsultationPrompt(defaultRepo, sDefault, 'hi', true)).toContain('create or update `specs/<slug>.md` when asked.');

    const fullSpecRepo = makeTempDir('crucible-prompt-full-');
    fs.mkdirSync(path.join(fullSpecRepo, 'specifications'), { recursive: true });
    const sFull = createSession(fullSpecRepo, 'Full');
    expect(buildConsultationPrompt(fullSpecRepo, sFull, 'hi', true)).toContain('create or update `specifications/<slug>.md` when asked.');

    const sCustom = createSession(customRepo, 'Custom');
    expect(buildConsultationPrompt(customRepo, sCustom, 'hi', true)).toContain('create or update `docs/specs/<slug>.md` when asked.');
  });
});

describe('runtime overview and cost report path resolution', () => {
  it('resolves runtime overview path with legacy fallback', () => {
    expect(RUNTIME_OVERVIEW_REL_PATH).toBe('.crucible-runtime/overview.md');
    expect(RUNTIME_COST_REPORT_REL_PATH).toBe('.crucible-runtime/cost-report.md');
    expect(RUNTIME_STATE_DB_REL_PATH).toBe('.crucible-runtime/crucible.db');

    const repo = makeTempDir('crucible-runtime-paths-');
    fs.writeFileSync(path.join(repo, 'crucible.config.json'), JSON.stringify({ paths: { docs: 'records/docs' } }), 'utf8');
    const rtOverview = path.join(repo, '.crucible-runtime', 'overview.md');
    const legacyOverview = path.join(repo, 'overview.md');

    // Neither exists -> defaults to .crucible-runtime/*
    expect(resolveOverviewFilePath(repo)).toBe(rtOverview);

    // Only legacy exists -> falls back to legacy
    fs.writeFileSync(legacyOverview, '# Legacy Overview\n', 'utf8');
    expect(resolveOverviewFilePath(repo)).toBe(legacyOverview);

    // Both exist -> prefers .crucible-runtime/*
    fs.mkdirSync(path.dirname(rtOverview), { recursive: true });
    fs.writeFileSync(rtOverview, '# Runtime Overview\n', 'utf8');
    expect(resolveOverviewFilePath(repo)).toBe(rtOverview);

    // Only runtime exists (legacy deleted) -> uses .crucible-runtime/*
    fs.rmSync(legacyOverview);
    expect(resolveOverviewFilePath(repo)).toBe(rtOverview);
  });

  it('resolves runtime cost-report path with legacy docsDir fallback', () => {
    const empty = makeTempDir('crucible-cost-empty-');
    expect(resolveCostReportFilePath('')).toBe(path.join('.crucible-runtime', 'cost-report.md'));

    const cases: Array<{
      name: string;
      setup: (repo: string) => string;
    }> = [
      {
        name: 'neither exists defaults to runtime path',
        setup: (repo) => path.join(repo, '.crucible-runtime', 'cost-report.md'),
      },
      {
        name: 'falls back to default docs/cost-report.md',
        setup: (repo) => {
          const p = path.join(repo, 'docs', 'cost-report.md');
          fs.mkdirSync(path.dirname(p), { recursive: true });
          fs.writeFileSync(p, '# Legacy Cost\n', 'utf8');
          return p;
        },
      },
      {
        name: 'falls back to auto-detected documentation/cost-report.md',
        setup: (repo) => {
          const p = path.join(repo, 'documentation', 'cost-report.md');
          fs.mkdirSync(path.dirname(p), { recursive: true });
          fs.writeFileSync(p, '# Doc Cost\n', 'utf8');
          return p;
        },
      },
      {
        name: 'falls back to configured paths.docs/cost-report.md',
        setup: (repo) => {
          fs.writeFileSync(path.join(repo, 'crucible.config.json'), JSON.stringify({ paths: { docs: 'records/docs' } }), 'utf8');
          const p = path.join(repo, 'records', 'docs', 'cost-report.md');
          fs.mkdirSync(path.dirname(p), { recursive: true });
          fs.writeFileSync(p, '# Custom Cost\n', 'utf8');
          return p;
        },
      },
      {
        name: 'prefers runtime cost-report.md over legacy file',
        setup: (repo) => {
          const legacy = path.join(repo, 'docs', 'cost-report.md');
          const rt = path.join(repo, '.crucible-runtime', 'cost-report.md');
          fs.mkdirSync(path.dirname(legacy), { recursive: true });
          fs.mkdirSync(path.dirname(rt), { recursive: true });
          fs.writeFileSync(legacy, '# Legacy Cost\n', 'utf8');
          fs.writeFileSync(rt, '# Runtime Cost\n', 'utf8');
          return rt;
        },
      },
      {
        name: 'uses runtime cost-report.md when only runtime exists',
        setup: (repo) => {
          const rt = path.join(repo, '.crucible-runtime', 'cost-report.md');
          fs.mkdirSync(path.dirname(rt), { recursive: true });
          fs.writeFileSync(rt, '# Runtime Cost\n', 'utf8');
          return rt;
        },
      },
      {
        name: 'ignores directory shadowing runtime cost-report.md and falls back to legacy',
        setup: (repo) => {
          const rt = path.join(repo, '.crucible-runtime', 'cost-report.md');
          const legacy = path.join(repo, 'docs', 'cost-report.md');
          fs.mkdirSync(rt, { recursive: true });
          fs.mkdirSync(path.dirname(legacy), { recursive: true });
          fs.writeFileSync(legacy, '# Legacy Cost\n', 'utf8');
          return legacy;
        },
      },
    ];

    expect(resolveCostReportFilePath(empty)).toBe(path.join(empty, '.crucible-runtime', 'cost-report.md'));
    for (const tc of cases) {
      const repo = makeTempDir('crucible-cost-case-');
      const expected = tc.setup(repo);
      expect(resolveCostReportFilePath(repo), tc.name).toBe(expected);
    }
  });
});
