import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');
const TSC_BIN = path.join(REPO_ROOT, 'node_modules', 'typescript', 'bin', 'tsc');

const CORE_ARTIFACTS = ['dist/cli.js', 'dist/intelligence/context/context-pack-worker.js'];
const VSCODE_ARTIFACTS = [
  'vscode-extension/dist/extension.js',
  'vscode-extension/dist/chat/chat-notifier.js',
  'vscode-extension/dist/chat/model-routing.js',
  'vscode-extension/dist/shared/project-paths.js',
  'vscode-extension/dist/shared/mermaid.js',
];

function runTsc(tsconfigRelPath: string): void {
  const res = spawnSync(
    process.execPath,
    [TSC_BIN, '-p', path.join(REPO_ROOT, tsconfigRelPath)],
    { cwd: REPO_ROOT, encoding: 'utf8', windowsHide: true },
  );
  if (res.error || res.status !== 0) {
    const details = [res.error?.message, res.stderr, res.stdout].filter(Boolean).join('\n').trim();
    throw new Error(
      `tsc build failed for ${tsconfigRelPath} (exit ${String(res.status)})${details ? `: ${details}` : ''}`,
    );
  }
}

export default function setup(): void {
  if (CORE_ARTIFACTS.some((rel) => !fs.existsSync(path.join(REPO_ROOT, rel)))) {
    runTsc('tsconfig.json');
  }
  if (VSCODE_ARTIFACTS.some((rel) => !fs.existsSync(path.join(REPO_ROOT, rel)))) {
    runTsc('vscode-extension/tsconfig.json');
  }
}
