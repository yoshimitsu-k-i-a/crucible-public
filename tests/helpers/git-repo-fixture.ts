import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DEFAULT_CONFIG } from '../../src/config.js';
import type { CrucibleConfig } from '../../src/types.js';
import { runGit } from '../../src/execution/worktree/git-client.js';

export const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');
export const CRUCIBLE_NODE_MODULES = path.join(REPO_ROOT, 'node_modules');

export interface CachedGitRepoTemplateOptions {
  prefix: string;
  userName: string;
  userEmail: string;
  populate: (repoDir: string) => void | Promise<void>;
}

export interface CachedGitRepoFactory {
  cloneRepo: (opts?: { linkNodeModules?: boolean | undefined }) => Promise<string>;
  dispose: () => void;
}

const RM_OPTIONS: fs.RmOptions = {
  recursive: true,
  force: true,
  maxRetries: 5,
  retryDelay: 100,
};

function unlinkLinkOrJunction(targetPath: string): void {
  try {
    fs.unlinkSync(targetPath);
  } catch {
    try {
      fs.rmdirSync(targetPath);
    } catch {
      /* ignore */
    }
  }
}

/** Recursively detaches symlinks and Windows directory junctions without following them into targets. */
export function detachLinksRecursive(dir: string): void {
  if (!fs.existsSync(dir)) return;
  try {
    if (fs.lstatSync(dir).isSymbolicLink()) {
      unlinkLinkOrJunction(dir);
      return;
    }
  } catch {
    return;
  }
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) {
      unlinkLinkOrJunction(full);
    } else if (entry.isDirectory()) {
      detachLinksRecursive(full);
    }
  }
}

/** Detaches links/junctions and removes every temporary directory in `dirs`. */
export function cleanupTempDirs(dirs: string[]): void {
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (!dir) continue;
    detachLinksRecursive(dir);
    fs.rmSync(dir, RM_OPTIONS);
  }
}

/** Lazily initializes one committed Git template repo per worker and clones isolated per-test copies via `fs.cpSync`. */
export function createCachedGitRepoFactory(options: CachedGitRepoTemplateOptions): CachedGitRepoFactory {
  let templatePromise: Promise<string> | null = null;
  let templateDir: string | null = null;
  let exitHookRegistered = false;

  const dispose = (): void => {
    const dirToRemove = templateDir;
    templatePromise = null;
    templateDir = null;
    if (exitHookRegistered) {
      process.off('exit', dispose);
      exitHookRegistered = false;
    }
    if (!dirToRemove) return;
    try {
      detachLinksRecursive(dirToRemove);
      fs.rmSync(dirToRemove, RM_OPTIONS);
    } catch {
      /* ignore */
    }
  };

  const initTemplate = async (): Promise<string> => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `${options.prefix}tpl-`));
    templateDir = dir;
    if (!exitHookRegistered) {
      process.once('exit', dispose);
      exitHookRegistered = true;
    }
    try {
      await runGit(dir, ['init', '-b', 'main']);
      await runGit(dir, ['config', 'user.name', options.userName]);
      await runGit(dir, ['config', 'user.email', options.userEmail]);
      await runGit(dir, ['config', 'core.autocrlf', 'false']);
      await options.populate(dir);
      await runGit(dir, ['add', '.']);
      await runGit(dir, ['commit', '-m', 'init']);
      return dir;
    } catch (err) {
      dispose();
      throw err;
    }
  };

  const ensureTemplate = (): Promise<string> => {
    if (!templatePromise) {
      templatePromise = initTemplate();
    }
    return templatePromise;
  };

  const cloneRepo = async (opts?: { linkNodeModules?: boolean | undefined }): Promise<string> => {
    const tpl = await ensureTemplate();
    const dest = fs.mkdtempSync(path.join(os.tmpdir(), options.prefix));
    fs.cpSync(tpl, dest, { recursive: true });
    if (opts?.linkNodeModules !== false) {
      fs.symlinkSync(
        CRUCIBLE_NODE_MODULES,
        path.join(dest, 'node_modules'),
        process.platform === 'win32' ? 'junction' : 'dir',
      );
    }
    return dest;
  };

  return { cloneRepo, dispose };
}

function buildForgeDefaultConfig(): CrucibleConfig {
  const config = structuredClone(DEFAULT_CONFIG);
  config.verifyCommands = [{ name: 'test', command: 'node test-runner.mjs' }];
  return config;
}

/** Creates a worker-cached Git repository factory matching the standard Forge test fixture. */
export function createForgeTempRepoFactory(): {
  createTempGitRepo: (tempDirs: string[]) => Promise<{ repo: string; config: CrucibleConfig; brainDir: string }>;
  dispose: () => void;
} {
  const factory = createCachedGitRepoFactory({
    prefix: 'crucible-forge-',
    userName: 'Crucible Forge Test',
    userEmail: 'forge@crucible.local',
    populate: (repo) => {
      const config = buildForgeDefaultConfig();
      fs.writeFileSync(
        path.join(repo, 'package.json'),
        JSON.stringify({ name: 'forge-demo', version: '0.1.0', type: 'module', scripts: { test: 'node test-runner.mjs' } }),
      );
      fs.writeFileSync(
        path.join(repo, 'test-runner.mjs'),
        [
          "import * as fs from 'node:fs';",
          "import * as modUtil from 'node:module';",
          "if (fs.existsSync('tests/bad.test.ts')) { console.error('bad.test.ts failed'); process.exit(1); }",
          "if (!fs.existsSync('src/calc.ts')) process.exit(0);",
          "const src = fs.readFileSync('src/calc.ts', 'utf8');",
          "const outputText = typeof modUtil.stripTypeScriptTypes === 'function'",
          "  ? modUtil.stripTypeScriptTypes(src, { mode: 'strip' })",
          "  : (() => {",
          "      const ts = modUtil.createRequire(import.meta.url)('./node_modules/typescript');",
          "      return ts.transpileModule(src, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText;",
          "    })();",
          "const mod = await import(`data:text/javascript;base64,${Buffer.from(outputText).toString('base64')}`);",
          "if (mod.square(4) !== 16) { console.error(`Expected square(4) === 16, got ${mod.square(4)}`); process.exit(1); }",
        ].join('\n') + '\n',
      );
      fs.writeFileSync(path.join(repo, 'crucible.config.json'), JSON.stringify(config, null, 2));
      fs.writeFileSync(path.join(repo, '.gitignore'), 'node_modules/\n.crucible-runtime/\n');
      fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
      fs.mkdirSync(path.join(repo, 'tests'), { recursive: true });
      fs.writeFileSync(path.join(repo, 'src', 'seed.ts'), 'export const SEED = 1;\n');
      fs.writeFileSync(
        path.join(repo, 'tests', 'seed.test.ts'),
        'import { expect, it } from "vitest";\nimport { SEED } from "../src/seed.js";\nit("seed", () => expect(SEED).toBe(1));\n',
      );
    },
  });

  const createTempGitRepo = async (
    tempDirs: string[],
  ): Promise<{ repo: string; config: CrucibleConfig; brainDir: string }> => {
    const repo = await factory.cloneRepo();
    const brainDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crucible-forge-brain-'));
    tempDirs.push(repo, brainDir);
    return { repo, config: buildForgeDefaultConfig(), brainDir };
  };

  return { createTempGitRepo, dispose: factory.dispose };
}

/** Builds the default CrucibleConfig used by usage-cost integration test repositories. */
export function buildUsageCostDefaultConfig(): CrucibleConfig {
  const config = structuredClone(DEFAULT_CONFIG);
  config.verifyCommands = [{ name: 'test', command: 'node test-runner.mjs' }];
  return config;
}

/** Creates a worker-cached Git repository factory matching the usage-cost test fixture. */
export function createUsageCostTempRepoFactory(): {
  initTempGitRepo: (tempDirs: string[]) => Promise<{ repo: string; config: CrucibleConfig }>;
  dispose: () => void;
} {
  const factory = createCachedGitRepoFactory({
    prefix: 'crucible-cost-git-',
    userName: 'Crucible Cost Test',
    userEmail: 'cost@crucible.local',
    populate: (repo) => {
      const config = buildUsageCostDefaultConfig();
      fs.writeFileSync(
        path.join(repo, 'package.json'),
        JSON.stringify({ name: 'cost-demo', version: '0.1.0', type: 'module', scripts: { test: 'node test-runner.mjs' } }),
      );
      fs.writeFileSync(path.join(repo, 'crucible.config.json'), JSON.stringify(config, null, 2));
      fs.writeFileSync(path.join(repo, '.gitignore'), 'node_modules/\n.crucible-runtime/\n');
      fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
      fs.mkdirSync(path.join(repo, 'tests'), { recursive: true });
      fs.mkdirSync(path.join(repo, 'specs'), { recursive: true });
      fs.writeFileSync(path.join(repo, 'src', 'seed.ts'), 'export const SEED = 1;\n');
      fs.writeFileSync(
        path.join(repo, 'tests', 'seed.test.ts'),
        'import { expect, it } from "vitest";\nit("seed", () => expect(1).toBe(1));\n',
      );
      fs.writeFileSync(
        path.join(repo, 'test-runner.mjs'),
        [
          "import * as fs from 'node:fs';",
          "import * as nodeModule from 'node:module';",
          "if (fs.existsSync('src/widget.ts')) {",
          "  const src = fs.readFileSync('src/widget.ts', 'utf8');",
          "  let outputText;",
          "  if (typeof nodeModule.stripTypeScriptTypes === 'function') {",
          "    outputText = nodeModule.stripTypeScriptTypes(src);",
          "  } else {",
          "    const { default: ts } = await import('typescript');",
          "    outputText = ts.transpileModule(src, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText;",
          "  }",
          "  const mod = await import('data:text/javascript;base64,' + Buffer.from(outputText, 'utf8').toString('base64'));",
          "  if (typeof mod.widget !== 'function' || mod.widget() !== 42) { console.error('Expected widget() === 42'); process.exit(1); }",
          "}",
        ].join('\n') + '\n',
      );
    },
  });

  const initTempGitRepo = async (
    tempDirs: string[],
  ): Promise<{ repo: string; config: CrucibleConfig }> => {
    const repo = await factory.cloneRepo();
    fs.mkdirSync(path.join(repo, 'specs'), { recursive: true });
    tempDirs.push(repo);
    return { repo, config: buildUsageCostDefaultConfig() };
  };

  return { initTempGitRepo, dispose: factory.dispose };
}
