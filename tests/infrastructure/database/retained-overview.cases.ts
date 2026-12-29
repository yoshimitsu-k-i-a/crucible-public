import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { expect, it } from 'vitest';
import { renderDoctorMarkdown } from '../../../src/cli/cli-views.js';
import { DEFAULT_CONFIG } from '../../../src/config.js';
import { buildOverviewData } from '../../../src/infrastructure/database/state-snapshot.js';
import { withStateDb } from '../../../src/infrastructure/database/state-db.js';
import { buildDoctorDiagnostics } from '../../../src/observability/health/dashboard-health.js';

export function retainedOverview() {
  it('excludes retired checkouts from overview actions but keeps live or reissued tasks visible', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'crucible-retained-'));
    const git = (...args: string[]) => execFileSync('git', args, { cwd: root, windowsHide: true });
    const now = '2026-12-07T01:00:00.000Z';
    try {
      git('init', '-b', 'main');
      git('-c', 'user.name=Fixture', '-c', 'user.email=test@example.org', 'commit', '--allow-empty', '-m', 'init');
      const base = path.join(root, '.crucible-runtime', 'worktrees');
      for (const slug of ['discarded', 'merged', 'running', 'reissued']) {
        git('worktree', 'add', '--detach', path.join(base, slug), 'HEAD');
      }
      withStateDb(root, db => {
        for (const slug of ['discarded', 'merged', 'running', 'reissued']) {
          db.upsertOrchestratorItem({
            id: slug, slug, title: slug, requestText: slug, sourceChatId: null, complexity: 'standard',
            stage: slug === 'merged' ? 'MERGED' : 'DISCARDED', scopeGlobs: [], dependsOn: [],
            gatePolicy: { designApproval: 'manual', mergeApproval: 'manual' }, priority: 0, activeSessionId: null,
            specPath: null, blockedReason: null, createdAt: now, updatedAt: now,
          });
        }
        db.upsertOrchestratorItem({ ...db.getOrchestratorItemBySlug('reissued')!, id: 'second', stage: 'IMPL_QUEUED' });
        db.upsertOrchestratorSession({
          id: 'live', itemId: 'running', slug: 'running', lane: 'impl', status: 'RUNNING',
          claimedScopes: [], workerRef: null, startedAt: now, endedAt: null, note: null,
        });
      });
      const overview = buildOverviewData(root, { readonly: true });
      expect(overview.activeTasks.map(t => t.slug).sort()).toEqual(['reissued', 'running']);
      expect(overview.actionItems.map(t => t.slug).sort()).toEqual(['reissued', 'running']);
      const diagnostics = buildDoctorDiagnostics(root, { config: DEFAULT_CONFIG });
      const md = renderDoctorMarkdown({
        config: DEFAULT_CONFIG, repoRoot: root, nodeVersion: process.version, binaries: [],
        productionLoc: { lines: 0, files: 0, maxProductionLines: 0, exceeded: false },
        auth: { codex: null, claude: null }, diagnostics,
      });
      expect(md).toContain('active=2, orphan=0, retained=2');
      expect(fs.existsSync(path.join(base, 'discarded', '.git'))).toBe(true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
}
