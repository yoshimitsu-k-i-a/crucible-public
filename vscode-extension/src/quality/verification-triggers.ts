import { escapeHtml } from '../shared/markdown.js';
import type { VscodeApi } from '../shared/vscode-api.js';

export const triggerConfig = 'crucible.config.json';

interface Selection {
  fast: string[];
  full: string[];
  visual: string[];
}

export interface VerificationPlan {
  triggers: { name: string; field: 'whenChanged' | 'skipWhenOnly' | 'changedGlobs'; paths: string[] }[];
  checks: { files: string[]; before: Selection; after: Selection }[];
}

export async function pickTrigger(win: VscodeApi['window'], triggers: VerificationPlan['triggers'], check: () => void) {
  if (!triggers.length) throw Error('No editable verification commands or visual review settings.');
  const items = triggers.map(t => ({
    label: t.name,
    description: t.field === 'changedGlobs' ? 'Visual review · changedGlobs' : 'Verification · ' + t.field,
    detail: t.paths.length ? t.paths.join(', ') : 'Not set',
    trigger: t,
  }));
  const item = await win.showQuickPick(items, { ignoreFocusOut: true, title: 'Select the target and condition to change' });
  if (!item) return;
  check();
  const { name, field, paths: previous } = item.trigger;
  const raw = await win.showInputBox({ ignoreFocusOut: true,
    prompt: name + ' · ' + field + ' — Enter all patterns as a JSON array. ' +
      (field === 'changedGlobs' ? 'The array cannot be empty.' : field === 'whenChanged' ? 'An empty array always runs the check.' : 'An empty array clears exclusions.'),
    value: JSON.stringify(previous), placeHolder: '["src/**","shared/**"]',
  });
  if (raw === undefined) return;
  let paths: unknown;
  try { paths = JSON.parse(raw); } catch { /* handled by the common validation below */ }
  if (!Array.isArray(paths) || paths.some(p => typeof p !== 'string' || !p.trim()) || (!paths.length && field === 'changedGlobs')) {
    throw Error('Check the JSON array of paths. Visual review requires at least one pattern.');
  }
  if (JSON.stringify(previous) === JSON.stringify(paths)) return;
  return { edit: { name, field, paths: paths as string[] }, previous };
}

export async function pickSimulationFiles(win: VscodeApi['window']) {
  const raw = await win.showInputBox({ ignoreFocusOut: true,
    prompt: 'Enter 1–32 comma-separated relative file paths to simulate changes individually and together.',
    placeHolder: 'src/new.ts, tests/new.test.ts',
  });
  if (raw === undefined) return;
  const files = raw.split(',').map(p => p.trim().replaceAll('\\', '/'));
  if (files.length > 32 || files.some(p => /[*?\x00-\x1f:]/.test(p) || p.split('/').some(s => !s || s === '.' || s === '..'))) {
    throw Error('Enter 1–32 relative file paths without wildcards.');
  }
  return files;
}

export function simulationHtml(checks: VerificationPlan['checks']) {
  const h = escapeHtml;
  const names = (list: string[]) => list.length ? h(list.join(', ')) : 'None';
  const cell = (s: Selection) => '<td>fast ' + names(s.fast) + '<br>full ' + names(s.full) +
    '<br>Visual review: ' + names(s.visual) + (s.visual.length > 1 ? ' <strong>Conflict</strong>' : '') + '</td>';
  const rows = checks.map(c => '<tr><th scope="row">' +
    (c.files.length > 1 ? 'Combined changes<br>' : '') + c.files.map(h).join('<br>') + '</th>' +
    cell(c.before) + cell(c.after) + '</tr>').join('');
  return '<section><h2>Preview verification targets</h2>' +
    '<p>Shows explicit verifyCommands and visual review selection. Excludes npm defaults and retries after failures. No checks or captures were run.</p>' +
    '<table><thead><tr><th>Changed files</th><th>Original main</th><th>Current candidate</th></tr></thead><tbody>' +
    rows + '</tbody></table></section>';
}
