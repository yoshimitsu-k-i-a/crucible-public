import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { BinaryResolution, ProviderKind } from '../../types.js';

const ENV_OVERRIDE_KEY: Record<ProviderKind, string> = { agy: 'CRUCIBLE_AGY_PATH', codex: 'CRUCIBLE_CODEX_PATH', claude: 'CRUCIBLE_CLAUDE_PATH' };

function compareVersionDesc(a: string, b: string): number {
  const partsA = a.match(/\d+/g)?.map(Number) ?? [];
  const partsB = b.match(/\d+/g)?.map(Number) ?? [];
  for (let i = 0; i < Math.max(partsA.length, partsB.length); i += 1) {
    const diff = (partsB[i] ?? 0) - (partsA[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return b.localeCompare(a);
}

function findInPath(binaryName: string, env: NodeJS.ProcessEnv): string | null {
  const rawPath = env['PATH'] ?? env['Path'] ?? '';
  if (!rawPath) return null;
  const exts = process.platform === 'win32' ? (env['PATHEXT'] ?? '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean) : [''];
  for (const dir of rawPath.split(path.delimiter).filter(Boolean)) {
    for (const ext of exts) {
      const fileName = process.platform === 'win32' && !binaryName.toLowerCase().endsWith(ext.toLowerCase()) ? `${binaryName}${ext}` : binaryName;
      const candidate = path.join(dir, fileName);
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
    }
  }
  return null;
}

function findInExtensionDirs(home: string, prefix: string, relativeBinarySegments: readonly string[]): string | null {
  for (const extRoot of [path.join(home, '.vscode', 'extensions'), path.join(home, '.antigravity', 'extensions')]) {
    if (!fs.existsSync(extRoot)) continue;
    const dirs = fs.readdirSync(extRoot, { withFileTypes: true }).filter((d) => d.isDirectory() && d.name.startsWith(prefix)).map((d) => d.name).sort(compareVersionDesc);
    for (const dirName of dirs) {
      const candidate = path.join(extRoot, dirName, ...relativeBinarySegments);
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
    }
  }
  return null;
}

function findKnownBinary(provider: ProviderKind, home: string): string | null {
  const win = process.platform === 'win32';
  if (provider === 'agy') {
    const candidate = path.join(home, '.gemini', 'bin', win ? 'agy.exe' : 'agy');
    return fs.existsSync(candidate) ? candidate : null;
  }
  if (provider === 'codex') {
    const extHit = findInExtensionDirs(home, 'openai.chatgpt-', win ? ['bin', 'windows-x86_64', 'codex.exe'] : ['bin', `${process.platform}-${process.arch}`, 'codex']);
    if (extHit) return extHit;
    const sandboxBin = path.join(home, '.codex', '.sandbox-bin', win ? 'codex.exe' : 'codex');
    return fs.existsSync(sandboxBin) ? sandboxBin : null;
  }
  const localClaude = path.join(home, '.local', 'bin', win ? 'claude.exe' : 'claude');
  return fs.existsSync(localClaude) ? localClaude : findInExtensionDirs(home, 'anthropic.claude-code-', ['resources', 'native-binary', win ? 'claude.exe' : 'claude']);
}

/** Resolves a provider CLI binary from explicit env override, PATH, or local IDE extension folders. */
export function resolveProviderBinary(provider: ProviderKind, env: NodeJS.ProcessEnv = process.env, homeDir = os.homedir()): BinaryResolution {
  const override = env[ENV_OVERRIDE_KEY[provider]]?.trim();
  if (override) return { provider, executablePath: override, source: 'env' };
  const pathHit = findInPath(provider, env);
  if (pathHit) return { provider, executablePath: pathHit, source: 'path' };
  const knownHit = findKnownBinary(provider, homeDir);
  return knownHit ? { provider, executablePath: knownHit, source: 'known-location' } : { provider, executablePath: null, source: 'missing' };
}

export function probeAllBinaries(env: NodeJS.ProcessEnv = process.env, homeDir = os.homedir()): BinaryResolution[] {
  return (['agy', 'codex', 'claude'] as const).map((provider) => resolveProviderBinary(provider, env, homeDir));
}
