import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { configDefaults, defineConfig } from 'vitest/config';
import { BaseSequencer, type WorkspaceSpec } from 'vitest/node';

export const DEFAULT_MAX_VITEST_WORKERS = 12;

export function resolveVitestMaxWorkers(cpuCount?: number, envMaxWorkers?: string): number {
  const resolvedCpuCount =
    cpuCount !== undefined && Number.isFinite(cpuCount)
      ? cpuCount
      : (typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length);
  const cpuCeiling = Math.max(1, Math.floor(resolvedCpuCount) - 1);

  const rawEnv = envMaxWorkers ?? process.env['CRUCIBLE_VITEST_MAX_WORKERS'];
  const trimmed = rawEnv?.trim();
  const parsed = trimmed !== undefined && /^\d+$/.test(trimmed) ? Number(trimmed) : Number.NaN;
  const configuredCap = Number.isInteger(parsed) && parsed >= 1 ? parsed : DEFAULT_MAX_VITEST_WORKERS;

  return Math.min(configuredCap, cpuCeiling);
}

export interface SequencerSpecLike {
  readonly moduleId: string;
  readonly project?: {
    readonly config?: {
      readonly root?: string | undefined;
    } | undefined;
  } | undefined;
}

function normalizeRelPosix(filePath: string): string {
  return filePath
    .trim()
    .replace(/\\/g, '/')
    .replace(/^(?:\.\/)+/, '')
    .replace(/^\/+/, '');
}

function resolveSpecRelPath(spec: SequencerSpecLike, rootDir?: string): string {
  const effectiveRoot = rootDir ?? spec.project?.config?.root;
  if (!effectiveRoot) return normalizeRelPosix(spec.moduleId);
  const absRoot = path.resolve(effectiveRoot);
  const absTarget = path.isAbsolute(spec.moduleId)
    ? path.resolve(spec.moduleId)
    : path.resolve(absRoot, spec.moduleId);
  const rootPosix = absRoot.replace(/\\/g, '/').replace(/\/+$/, '');
  const targetPosix = absTarget.replace(/\\/g, '/');
  if (process.platform === 'win32') {
    const prefix = `${rootPosix}/`;
    if (targetPosix.toLowerCase().startsWith(prefix.toLowerCase())) {
      return normalizeRelPosix(targetPosix.slice(prefix.length));
    }
  }
  return normalizeRelPosix(path.relative(absRoot, absTarget));
}

function readDurationCacheFile(filePath: string): Map<string, number> {
  const map = new Map<string, number>();
  try {
    if (!fs.existsSync(filePath)) return map;
    const raw: unknown = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return map;
    const record = raw as Record<string, unknown>;
    const candidate = record['durations'] && typeof record['durations'] === 'object' && !Array.isArray(record['durations'])
      ? (record['durations'] as Record<string, unknown>)
      : (record['schemaVersion'] === undefined ? record : null);
    if (!candidate) return map;
    for (const [rawKey, rawVal] of Object.entries(candidate)) {
      const key = normalizeRelPosix(rawKey);
      if (!key || typeof rawVal !== 'number' || !Number.isFinite(rawVal) || rawVal < 0) continue;
      map.set(key, rawVal);
    }
  } catch {
    return new Map<string, number>();
  }
  return map;
}

function readProfileFallbackFile(filePath: string): Map<string, number> {
  const map = new Map<string, number>();
  try {
    if (!fs.existsSync(filePath)) return map;
    const raw: unknown = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return map;
    const files = (raw as { files?: unknown }).files;
    if (!Array.isArray(files)) return map;
    for (const entry of files) {
      if (!entry || typeof entry !== 'object') continue;
      const item = entry as { file?: unknown; durationMs?: unknown };
      if (typeof item.file !== 'string' || typeof item.durationMs !== 'number') continue;
      if (!Number.isFinite(item.durationMs) || item.durationMs < 0) continue;
      const key = normalizeRelPosix(item.file);
      if (key) map.set(key, item.durationMs);
    }
  } catch {
    return new Map<string, number>();
  }
  return map;
}

function loadTestDurations(rootDir: string): Map<string, number> {
  const cached = readDurationCacheFile(path.join(rootDir, '.crucible-runtime', 'test-durations.json'));
  if (cached.size > 0) return cached;
  return readProfileFallbackFile(path.join(rootDir, '.crucible-runtime', 'test-profile.json'));
}

export function sortSpecsByProfileDuration<T extends SequencerSpecLike>(
  specs: readonly T[],
  durationsByRelPath: ReadonlyMap<string, number> | Readonly<Record<string, number>>,
  rootDir?: string,
): T[] {
  const normalizedDurations = new Map<string, number>();
  const entries = durationsByRelPath instanceof Map
    ? durationsByRelPath.entries()
    : Object.entries(durationsByRelPath);
  for (const [rawKey, rawVal] of entries) {
    const key = normalizeRelPosix(rawKey);
    if (!key || typeof rawVal !== 'number' || !Number.isFinite(rawVal) || rawVal < 0) continue;
    normalizedDurations.set(key, rawVal);
  }

  return specs
    .map((spec, index) => {
      const relPath = resolveSpecRelPath(spec, rootDir);
      const durationMs = normalizedDurations.get(relPath) ?? -1;
      return { spec, index, relPath, durationMs };
    })
    .sort((a, b) => {
      if (b.durationMs !== a.durationMs) return b.durationMs - a.durationMs;
      if (a.relPath < b.relPath) return -1;
      if (a.relPath > b.relPath) return 1;
      return a.index - b.index;
    })
    .map((entry) => entry.spec);
}

export class ProfileLptSequencer extends BaseSequencer {
  override async sort(files: WorkspaceSpec[]): Promise<WorkspaceSpec[]> {
    const rootDir = this.ctx.config.root;
    const durations = loadTestDurations(rootDir);
    return sortSpecsByProfileDuration(files, durations, rootDir);
  }
}

export default defineConfig({
  // Worktrees share node_modules through a junction. Keep Vitest writes local.
  cacheDir: fileURLToPath(new URL('./.crucible-runtime/vite', import.meta.url)),
  test: {
    globalSetup: [fileURLToPath(new URL('./tests/helpers/vitest-global-setup.ts', import.meta.url))],
    minWorkers: 1,
    maxWorkers: resolveVitestMaxWorkers(),
    testTimeout: 0,
    hookTimeout: 0,
    sequence: {
      sequencer: ProfileLptSequencer,
    },
    include: ['tests/**/*.test.ts'],
    exclude: [
      ...configDefaults.exclude,
      '.crucible-runtime/**',
      'dist/**',
      'vscode-extension/dist/**',
    ],
  },
});
