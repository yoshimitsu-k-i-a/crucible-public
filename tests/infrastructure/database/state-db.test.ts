import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_BUSY_TIMEOUT_MS,
  exportLedgerJsonl,
  getStateDbPath,
  MAX_TASK_EVENTS,
  openStateDb,
  type ProjectAssessment,
  rebuildStateDb,
  STATE_DB_REL_PATH,
  STATE_DB_SCHEMA_VERSION,
  withStateDb,
} from '../../../src/infrastructure/database/state-db.js';
import { runCli } from '../../../src/cli.js';
import {
  buildCrucibleGuidancePromptBlock,
  COMPACT_CRUCIBLE_DOCTRINE,
  CRUCIBLE_DOC_FILE_NAME,
  ESSENTIAL_DOC_FILE_NAME,
  INIT_CRUCIBLE_MD,
  INIT_SKILL_MD,
  loadCrucibleGuidance,
  loadProjectEssential,
  MAX_CRUCIBLE_GUIDANCE_BYTES,
} from '../../../src/intelligence/context/crucible-guidance.js';
import { FALLBACK_SKILL_MD, type ActiveTaskStatus } from '../../../src/infrastructure/database/state-snapshot.js';
import type { LedgerEntry, LifecycleLedgerEntry, UsageLedgerEntry } from '../../../src/observability/cost/usage-cost.js';

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');

const tempDirs: string[] = [];

function mkRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crucible-state-db-'));
  tempDirs.push(dir);
  return dir;
}

function makeUsage(id: string, overrides: Partial<UsageLedgerEntry> = {}): UsageLedgerEntry {
  return {
    id,
    kind: 'usage',
    timestamp: '2026-11-22T01:00:00.000Z',
    slug: 'demo-task',
    feature: 'demo-feat',
    role: 'run',
    provider: 'agy',
    model: 'gemini-pro-orchestrator-neon',
    billing: 'subscription',
    rework: false,
    usage: { inputTokens: 100, cachedInputTokens: 20, outputTokens: 30 },
    ...overrides,
  };
}

function makeLifecycle(id: string, overrides: Partial<LifecycleLedgerEntry> = {}): LifecycleLedgerEntry {
  return {
    id,
    kind: 'lifecycle',
    timestamp: '2026-11-22T02:00:00.000Z',
    event: 'merge',
    slug: 'demo-task',
    feature: 'demo-feat',
    deliveredLines: 42,
    ...overrides,
  };
}

function makeStatus(slug: string, overrides: Partial<ActiveTaskStatus> = {}): ActiveTaskStatus {
  return {
    slug,
    phase: 'STARTED',
    headSha: 'abc1234',
    verifiedSha: null,
    verifyPassed: null,
    verifyAttempts: 0,
    note: 'working',
    updatedAt: '2026-11-22T01:00:00.000Z',
    ...overrides,
  };
}

function expectPlainProtos(values: unknown[]): void {
  for (const v of values) {
    if (v && typeof v === 'object') expect(Object.getPrototypeOf(v)).toBe(Object.prototype);
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('CRUCIBLE.md doctrine, AGENTS.md decoupling, and crucible-guidance loader', () => {
  const forbiddenModelAndLegacyTokens = [
    'Orchestrator Gemini',
    'Fable',
    'Astra',
    'claude-fable',
    'gemini-',
    'gpt-',
    '80k',
    'maxTaskNetLines: 1000',
    'maxProductionLines',
    'docs/usage.jsonl',
    'docs/cost-report.md',
    'crucible ask',
    'crucible debate',
    'crucible discuss',
    'crucible pending',
    'crucible recheck',
    'crucible criteria',
    'crucible forge',
    'crucible accept',
    'crucible discard',
    'crucible blind',
    'crucible reverify',
  ];

  it('keeps INIT_CRUCIBLE_MD, INIT_SKILL_MD, repo-root docs, and AGENTS.md decoupled and free of stale/volatile refs', () => {
    const repoRoot = path.resolve(import.meta.dirname, '../../..');
    const doctrine = fs.readFileSync(path.join(repoRoot, CRUCIBLE_DOC_FILE_NAME), 'utf8').replace(/\r\n/g, '\n');
    const repoSkill = fs.readFileSync(path.join(repoRoot, '.agents', 'skills', 'crucible', 'SKILL.md'), 'utf8').replace(/\r\n/g, '\n');

    expect(FALLBACK_SKILL_MD).toBe(INIT_SKILL_MD);
    expect(INIT_SKILL_MD).toMatch(/^---\nname: crucible\ndescription:/);
    for (const text of [INIT_CRUCIBLE_MD, INIT_SKILL_MD, doctrine, repoSkill, COMPACT_CRUCIBLE_DOCTRINE]) {
      for (const forbidden of forbiddenModelAndLegacyTokens) {
        expect(text).not.toContain(forbidden);
      }
    }

    const agents = fs.readFileSync(path.join(repoRoot, 'AGENTS.md'), 'utf8');
    expect(agents).not.toContain('CRUCIBLE.md');
    expect(agents).not.toMatch(/crucible\s+(?:forge|blind|accept|discard|overview)/i);
  });

  it('loads repo-root ESSENTIAL.md cleanly without truncation, resolves all spec links, and composes with CRUCIBLE.md', () => {
    const repoRoot = path.resolve(import.meta.dirname, '../../..');
    const ess = loadProjectEssential(repoRoot);
    expect(ess.source).toBe('file');
    expect(ess.truncated).toBe(false);
    expect(ess.contentHash).toMatch(/^[0-9a-f]{64}$/);
    const byteLength = Buffer.byteLength(ess.content, 'utf8');
    expect(byteLength).toBeLessThanOrEqual(8_000);
    expect(byteLength).toBeLessThan(MAX_CRUCIBLE_GUIDANCE_BYTES);

    for (const heading of [
      '## 1. Purpose (目的)',
      '## 2. Core Invariants, Exceptions & Release Conditions (不変条件・適用範囲・例外と解除条件)',
      '## 3. Discretion Scope (裁量範囲)',
      '## 4. Priority & Precedence (優先順位・矛盾時の判断基準)',
      '## 5. Primary Source Index (原典索引)',
    ]) {
      expect(ess.content).toContain(heading);
    }
    for (const forbidden of forbiddenModelAndLegacyTokens) {
      expect(ess.content).not.toContain(forbidden);
    }

    const specRefs = new Set(Array.from(ess.content.matchAll(/`(specs\/[^`*\s]+\.md)`/g), (m) => m[1]!));
    expect(specRefs.size).toBeGreaterThanOrEqual(16);
    for (const relPath of specRefs) {
      expect(fs.existsSync(path.join(repoRoot, relPath)), `Missing spec ref: ${relPath}`).toBe(true);
    }

    const block = buildCrucibleGuidancePromptBlock(repoRoot, { fallback: 'compact' });
    expect(block).not.toBeNull();
    expect(block!.source).toBe('file');
    expect(block!.truncated).toBe(false);
    expect(block!.markdown).toContain('## Crucible Operating Doctrine (CRUCIBLE.md)');
    expect(block!.markdown).toContain('## Project Essential Context (ESSENTIAL.md)');
  });

  it.each([
    { name: 'missing with none fallback', setup: 'missing' as const, fallback: 'none' as const, expectedSource: 'none' as const, expectBlock: false },
    { name: 'missing with compact fallback', setup: 'missing' as const, fallback: 'compact' as const, expectedSource: 'fallback' as const, expectBlock: true },
    { name: 'blank file opts out even with compact fallback', setup: 'blank' as const, fallback: 'compact' as const, expectedSource: 'none' as const, expectBlock: false },
    { name: 'regular file loads content and stable SHA-256', setup: 'file' as const, fallback: 'none' as const, expectedSource: 'file' as const, expectBlock: true },
    { name: 'symlink is rejected safely', setup: 'symlink' as const, fallback: 'compact' as const, expectedSource: 'none' as const, expectBlock: false },
  ])('loadCrucibleGuidance handles $name', ({ setup, fallback, expectedSource, expectBlock }) => {
    const repo = mkRepo();
    const docPath = path.join(repo, CRUCIBLE_DOC_FILE_NAME);
    if (setup === 'blank') {
      fs.writeFileSync(docPath, '   \n\t\n', 'utf8');
    } else if (setup === 'file') {
      fs.writeFileSync(docPath, '# Custom Doctrine\nKeep it minimal.\n', 'utf8');
    } else if (setup === 'symlink') {
      const outside = mkRepo();
      const target = path.join(outside, 'outside.md');
      fs.writeFileSync(target, 'secret', 'utf8');
      try {
        fs.symlinkSync(target, docPath);
      } catch {
        return;
      }
    }

    const res = loadCrucibleGuidance(repo, { fallback });
    expect(res.source).toBe(expectedSource);
    const block = buildCrucibleGuidancePromptBlock(repo, { fallback });
    expect(block !== null).toBe(expectBlock);
    if (expectedSource === 'fallback') {
      expect(res.content).toBe(COMPACT_CRUCIBLE_DOCTRINE);
      expect(res.contentHash).toMatch(/^[0-9a-f]{64}$/);
      expect(block?.markdown).toContain('## Crucible Operating Doctrine (Built-in Default)');
    } else if (expectedSource === 'file') {
      const res2 = loadCrucibleGuidance(repo, { fallback });
      expect(res.contentHash).toBe(res2.contentHash);
      expect(res.contentHash).toMatch(/^[0-9a-f]{64}$/);
      expect(block?.markdown).toContain('## Crucible Operating Doctrine (CRUCIBLE.md)');
    } else {
      expect(res.contentHash).toBe('');
    }
  });

  it('truncates oversized UTF-8 multi-byte CRUCIBLE.md safely without replacement characters', () => {
    const repo = mkRepo();
    fs.writeFileSync(path.join(repo, CRUCIBLE_DOC_FILE_NAME), '本質集中テスト'.repeat(40), 'utf8');
    const res = loadCrucibleGuidance(repo, { maxBytes: 80 });
    expect(res.source).toBe('file');
    expect(res.truncated).toBe(true);
    expect(res.content).toContain('... [truncated]');
    expect(res.content).not.toContain('\uFFFD');
    expect(Buffer.byteLength(res.content, 'utf8')).toBeLessThanOrEqual(80);
  });

  it.each([
    { name: 'missing', setup: 'missing' as const, expectedSource: 'none' as const },
    { name: 'blank', setup: 'blank' as const, expectedSource: 'none' as const },
    { name: 'directory', setup: 'dir' as const, expectedSource: 'none' as const },
    { name: 'regular file', setup: 'file' as const, expectedSource: 'file' as const },
    { name: 'symlink rejected', setup: 'symlink' as const, expectedSource: 'none' as const },
  ])('loadProjectEssential handles $name with zero fallback', ({ setup, expectedSource }) => {
    const repo = mkRepo();
    const essPath = path.join(repo, ESSENTIAL_DOC_FILE_NAME);
    if (setup === 'blank') {
      fs.writeFileSync(essPath, '   \n\t\n', 'utf8');
    } else if (setup === 'dir') {
      fs.mkdirSync(essPath);
    } else if (setup === 'file') {
      fs.writeFileSync(essPath, '# Product Intent\nCore contract.\n', 'utf8');
    } else if (setup === 'symlink') {
      const outside = mkRepo();
      const target = path.join(outside, 'secret.md');
      fs.writeFileSync(target, 'secret', 'utf8');
      try {
        fs.symlinkSync(target, essPath);
      } catch {
        return;
      }
    }

    const res = loadProjectEssential(repo);
    expect(res.source).toBe(expectedSource);
    if (expectedSource === 'file') {
      expect(res.content).toContain('# Product Intent');
      expect(res.contentHash).toMatch(/^[0-9a-f]{64}$/);
      expect(res.truncated).toBe(false);
    } else {
      expect(res).toEqual({ source: 'none', content: '', contentHash: '', truncated: false });
    }
  });

  it('truncates oversized UTF-8 multi-byte ESSENTIAL.md safely without replacement characters', () => {
    const repo = mkRepo();
    fs.writeFileSync(path.join(repo, ESSENTIAL_DOC_FILE_NAME), '本質文脈テスト'.repeat(40), 'utf8');
    const res = loadProjectEssential(repo, { maxBytes: 80 });
    expect(res.source).toBe('file');
    expect(res.truncated).toBe(true);
    expect(res.content).toContain('... [truncated]');
    expect(res.content).not.toContain('\uFFFD');
    expect(Buffer.byteLength(res.content, 'utf8')).toBeLessThanOrEqual(80);
  });

  it.each([
    { name: 'both missing, fallback none', doc: 'missing' as const, ess: 'missing' as const, fallback: 'none' as const, includeEssential: true, expectNull: true, expectDoc: false, expectEss: false },
    { name: 'missing doctrine + fallback + missing essential', doc: 'missing' as const, ess: 'missing' as const, fallback: 'compact' as const, includeEssential: true, expectNull: false, expectDoc: true, expectEss: false },
    { name: 'present doctrine + missing essential preserves doctrine hash', doc: 'file' as const, ess: 'missing' as const, fallback: 'none' as const, includeEssential: true, expectNull: false, expectDoc: true, expectEss: false },
    { name: 'missing doctrine (none) + present essential', doc: 'missing' as const, ess: 'file' as const, fallback: 'none' as const, includeEssential: true, expectNull: false, expectDoc: false, expectEss: true },
    { name: 'blank doctrine opt-out + present essential', doc: 'blank' as const, ess: 'file' as const, fallback: 'compact' as const, includeEssential: true, expectNull: false, expectDoc: false, expectEss: true },
    { name: 'fallback doctrine + present essential', doc: 'missing' as const, ess: 'file' as const, fallback: 'compact' as const, includeEssential: true, expectNull: false, expectDoc: true, expectEss: true },
    { name: 'present doctrine + present essential', doc: 'file' as const, ess: 'file' as const, fallback: 'none' as const, includeEssential: true, expectNull: false, expectDoc: true, expectEss: true },
    { name: 'present doctrine + blank essential preserves doctrine hash', doc: 'file' as const, ess: 'blank' as const, fallback: 'none' as const, includeEssential: true, expectNull: false, expectDoc: true, expectEss: false },
    { name: 'includeEssential false omits essential', doc: 'file' as const, ess: 'file' as const, fallback: 'none' as const, includeEssential: false, expectNull: false, expectDoc: true, expectEss: false },
  ])('buildCrucibleGuidancePromptBlock composes $name', ({ doc, ess, fallback, includeEssential, expectNull, expectDoc, expectEss }) => {
    const repo = mkRepo();
    if (doc === 'file') fs.writeFileSync(path.join(repo, CRUCIBLE_DOC_FILE_NAME), '# Doctrine\nKeep small.\n', 'utf8');
    if (doc === 'blank') fs.writeFileSync(path.join(repo, CRUCIBLE_DOC_FILE_NAME), '  \n', 'utf8');
    if (ess === 'file') fs.writeFileSync(path.join(repo, ESSENTIAL_DOC_FILE_NAME), '# Essential v1\nIntent.\n', 'utf8');
    if (ess === 'blank') fs.writeFileSync(path.join(repo, ESSENTIAL_DOC_FILE_NAME), '\t\n', 'utf8');

    const doctrine = loadCrucibleGuidance(repo, { fallback });
    const block = buildCrucibleGuidancePromptBlock(repo, { fallback, includeEssential });
    if (expectNull) {
      expect(block).toBeNull();
      return;
    }
    expect(block).not.toBeNull();
    expect(block!.markdown.includes('## Crucible Operating Doctrine')).toBe(expectDoc);
    expect(block!.markdown.includes('## Project Essential Context (ESSENTIAL.md)')).toBe(expectEss);
    if (!expectEss) {
      expect(block!.contentHash).toBe(doctrine.contentHash);
    } else {
      expect(block!.contentHash).not.toBe(doctrine.contentHash);
      expect(block!.contentHash).toMatch(/^[0-9a-f]{64}$/);
      fs.writeFileSync(path.join(repo, ESSENTIAL_DOC_FILE_NAME), '# Essential v2\nUpdated.\n', 'utf8');
      const updated = buildCrucibleGuidancePromptBlock(repo, { fallback, includeEssential });
      expect(updated?.contentHash).not.toBe(block!.contentHash);
    }
  });
});

describe('state-db schema, WAL, prototypes, and Windows lock cleanup', () => {
  it('rolls back the column and version together if migration fails after ALTER TABLE', () => {
    const repo = mkRepo();
    withStateDb(repo, db => db.upsertTaskStatus(makeStatus('interrupted', { verifyAttempts: 2 })));
    const raw = new DatabaseSync(getStateDbPath(repo));
    try {
      raw.exec(`
        ALTER TABLE task_status DROP COLUMN effort_excluded_failures;
        PRAGMA user_version = 17;
        UPDATE task_status SET phase = 'SURGEON_RUNNING';
        CREATE TRIGGER stop_upgrade BEFORE UPDATE ON task_status
        BEGIN SELECT RAISE(ABORT, 'migration interrupted'); END;
      `);
      expect(() => withStateDb(repo, db => db.getTaskStatus('interrupted'))).toThrow('migration interrupted');
      expect(raw.prepare('PRAGMA user_version').get()?.['user_version']).toBe(17);
      expect(raw.prepare("SELECT 1 FROM pragma_table_info('task_status') WHERE name='effort_excluded_failures'").get()).toBeUndefined();
      raw.exec('DROP TRIGGER stop_upgrade');
    } finally {
      raw.close();
    }
    withStateDb(repo, db => {
      expect(db.getTaskStatus('interrupted')).toMatchObject({ phase: 'WORKER_RUNNING', verifyAttempts: 2 });
    });
  });

  it('adds the inspection input column to v18 work orders without losing task state', () => {
    const repo = mkRepo();
    const legacy = makeStatus('legacy');
    withStateDb(repo, db => db.upsertTaskStatus(legacy));
    const raw = new DatabaseSync(getStateDbPath(repo));
    try { raw.exec('ALTER TABLE work_orders DROP COLUMN inspection_input_json; PRAGMA user_version = 18;'); }
    finally { raw.close(); }
    expect(withStateDb(repo, db => db.getTaskStatus('legacy'))).toEqual(legacy);
    const migrated = new DatabaseSync(getStateDbPath(repo), { readOnly: true });
    try { expect(migrated.prepare('SELECT inspection_input_json FROM work_orders').all()).toEqual([]); }
    finally { migrated.close(); }
  });

  it.each([17, 18])('repairs missing exclusion column at v%i and clears exclusions on a fresh start', (version) => {
    const repo = mkRepo();
    const legacy = makeStatus('legacy', { verifyAttempts: 3 });
    withStateDb(repo, db => db.upsertTaskStatus(legacy));
    const raw = new DatabaseSync(getStateDbPath(repo));
    try {
      raw.exec(`ALTER TABLE task_status DROP COLUMN effort_excluded_failures; PRAGMA user_version = ${version};`);
    } finally {
      raw.close();
    }
    withStateDb(repo, db => {
      expect(db.getTaskStatus('legacy')).toEqual(legacy);
      db.upsertTaskStatus({ ...legacy, effortExcludedFailures: 2 });
    });
    withStateDb(repo, db => {
      const resumed = db.getTaskStatus('legacy')!;
      expect(resumed.effortExcludedFailures).toBe(2);
      db.upsertTaskStatus({ ...resumed, verifyAttempts: 0 });
      expect(db.getTaskStatus('legacy')?.effortExcludedFailures).toBeUndefined();
    });
  });

  it('initializes WAL mode, the current schema, plain prototypes, readonly mode, and immediate rmSync after close', () => {
    const repo = mkRepo();
    expect(STATE_DB_REL_PATH).toBe('.crucible-runtime/crucible.db');
    expect(DEFAULT_BUSY_TIMEOUT_MS).toBe(5000);

    const dbPath = getStateDbPath(repo);
    withStateDb(repo, (db) => {
      db.setMeta('k1', 'v1');
      expect(db.getMeta('k1')).toBe('v1');
      expect(db.getMeta('missing')).toBeNull();
      db.upsertTaskStatus(makeStatus('alpha'));
    });

    const raw = new DatabaseSync(dbPath);
    try {
      const jm = raw.prepare('PRAGMA journal_mode').get();
      const uv = raw.prepare('PRAGMA user_version').get();
      expect(jm?.['journal_mode']).toBe('wal');
      expect(uv?.['user_version']).toBe(STATE_DB_SCHEMA_VERSION);
    } finally {
      raw.close();
    }

    withStateDb(repo, (ro) => {
      const status = ro.getTaskStatus('alpha');
      const events = ro.listTaskEvents();
      const marker = ro.getLatestChangeMarker();
      expect(status?.slug).toBe('alpha');
      expectPlainProtos([status, ...events, marker]);
    }, { readonly: true });

    // Immediate Windows directory removal after withStateDb verifies no lingering -wal/-shm handle locks.
    fs.rmSync(repo, { recursive: true, force: true });
    expect(fs.existsSync(repo)).toBe(false);
  });
});

describe('project assessments', () => {
  it('keeps a v13 database readable without migration, then retains each candidate across upserts and a rebuild', () => {
    expect(STATE_DB_SCHEMA_VERSION).toBeGreaterThan(13);
    const repo = mkRepo();
    withStateDb(repo, db => db.setMeta('keep', 'original'));
    const seed = new DatabaseSync(getStateDbPath(repo));
    try {
      seed.exec('DROP TABLE project_assessments; PRAGMA user_version = 13;');
    } finally {
      seed.close();
    }
    const read = () => withStateDb(repo, db => db.listProjectAssessments(), { readonly: true });
    expect(read()).toEqual([]);
    const check = new DatabaseSync(getStateDbPath(repo), { readOnly: true });
    try {
      expect(check.prepare('PRAGMA user_version').get()?.['user_version']).toBe(13);
    } finally {
      check.close();
    }
    const manual: ProjectAssessment = {
      workOrderId: 'test-order', candidateSha: '', decidedAt: '2026-12-25T03:30:00.000Z', revision: 1,
      aiApproved: null, decision: 'pending', repeatFeedback: null, repeatApproach: null, handoff: null, minutes: null,
    };
    const first: ProjectAssessment = {
      ...manual, candidateSha: 'a'.repeat(40), decidedAt: '2026-12-25T04:00:00.000Z',
      aiApproved: true, decision: 'rejected', repeatFeedback: 2, repeatApproach: 0, handoff: 'missed', minutes: 0,
    };
    const updated = { ...first, revision: 2, minutes: 2.5 };
    const other: ProjectAssessment = {
      ...first, candidateSha: 'b'.repeat(40), decidedAt: '2026-12-25T04:15:00.000Z',
      aiApproved: false, decision: 'accepted', handoff: 'matched',
    };
    withStateDb(repo, db => {
      expect(db.getMeta('keep')).toBe('original');
      for (const item of [manual, first, other, updated]) db.saveProjectAssessment(item);
    });
    expect(read()).toEqual([other, updated, manual]);
    rebuildStateDb(repo, { force: true });
    expect(read()).toEqual([other, updated, manual]);
  });
});

describe('task_status and task_events', () => {
  it('keeps measurement retention and cursors independent of task history in both directions', () => {
    const repo = mkRepo(), slug = 'history';
    withStateDb(repo, db => db.runInTransaction(() => {
      const failed = db.appendTaskEvent({ slug, eventType: 'verify_failed' });
      const recovery = db.appendTaskEvent({ slug, eventType: 'orchestrator_auto_recover' });
      for (let i = 0; i <= MAX_TASK_EVENTS * 2; i++) {
        db.appendTaskEvent({ slug: i % 2 ? slug : 'other', eventType: i % 2 ? 'forge_input' : 'review_timing' });
      }
      expect(db.listTaskEvents()).toEqual([failed, recovery]);
      const measured = db.listTaskEvents({ stream: 'measurements' });
      expect(measured).toHaveLength(MAX_TASK_EVENTS);
      expect(db.appendTaskEvent({ slug, eventType: 'accepted' }).id).toBe(recovery.id + 1);
      for (let i = 0; i < MAX_TASK_EVENTS * 2; i++) db.appendTaskEvent({ slug, eventType: 'status_update' });
      expect(db.listTaskEvents({ stream: 'measurements' })).toEqual(measured);
    }));
  });

  it('reads legacy measurements without mutation, then separates them on upgrade and rebuild', () => {
    const repo = mkRepo(), slug = 'legacy';
    withStateDb(repo, db => db.appendTaskEvent({ slug, eventType: 'verify_failed' }));
    const seed = new DatabaseSync(getStateDbPath(repo));
    try {
      seed.exec(`DROP TABLE forge_measurements;
        INSERT INTO task_events(timestamp, slug, event_type, detail) VALUES
        ('2026-12-27T00:00:00Z','legacy','forge_input','{}'),
        ('2026-12-27T00:00:01Z','legacy','review_timing','{}');
        PRAGMA user_version = 15;`);
    } finally { seed.close(); }
    const check = (readonly: boolean) => withStateDb(repo, db => {
      expect(db.listTaskEvents({ slug }).map(e => e.eventType)).toEqual(['verify_failed']);
      expect(db.listTaskEvents({ slug, stream: 'measurements' }).map(e => e.eventType)).toEqual(['forge_input', 'review_timing']);
    }, { readonly });
    check(true);
    const raw = new DatabaseSync(getStateDbPath(repo), { readOnly: true });
    try { expect(raw.prepare('PRAGMA user_version').get()?.['user_version']).toBe(15); } finally { raw.close(); }
    check(false);
    check(false);
    rebuildStateDb(repo, { force: true });
    check(true);
  });

  it('round-trips full and minimal ActiveTaskStatus, validates slugs, and handles deleteTaskStatus', () => {
    const repo = mkRepo();
    const minimal = makeStatus('min-task');
    const silent = makeStatus('silent-task');
    const full: ActiveTaskStatus = makeStatus('full-task', {
      phase: 'VERIFIED_READY',
      baseRef: 'main',
      headSha: 'head999',
      verifiedSha: 'head999',
      verifyPassed: true,
      verifyAttempts: 2,
      lastConversationId: 'conv-123',
      initialHeadSha: 'init000',
      startedAt: '2026-11-22T00:30:00.000Z',
      verification: {
        targetDir: '/tmp/wt',
        passed: true,
        productionFiles: 12,
        productionLines: 450,
        maxProductionLines: 10000,
        steps: [{ step: 'typecheck', passed: true, durationMs: 120, detail: 'ok' }],
      },
      note: 'verified cleanly',
    });

    withStateDb(repo, (db) => {
      expect(() => db.getTaskStatus('../bad')).toThrow(/Invalid slug/);
      db.upsertTaskStatus(minimal);
      db.upsertTaskStatus(silent, false);
      db.upsertTaskStatus(full, { eventType: 'verify_pass', detail: 'all good' });

      expect(db.getTaskStatus('min-task')).toEqual(minimal);
      expect(db.getTaskStatus('full-task')).toEqual(full);
      expect(db.listTaskStatuses().map((s) => s.slug)).toEqual(['full-task', 'min-task', 'silent-task']);

      const events = db.listTaskEvents();
      expect(events.map((e) => [e.slug, e.eventType])).toEqual([
        ['min-task', 'status_update'],
        ['full-task', 'verify_pass'],
      ]);

      expect(db.deleteTaskStatus('silent-task')).toBe(true);
      expect(db.listTaskEvents()).toHaveLength(2);
      expect(db.deleteTaskStatus('min-task', { eventType: 'task_accepted', detail: 'merged' })).toBe(true);
      expect(db.deleteTaskStatus('min-task', { eventType: 'duplicate' })).toBe(false);
      expect(db.getTaskStatus('min-task')).toBeNull();
      expect(db.listTaskEvents({ slug: 'min-task' }).map((e) => e.eventType)).toEqual(['status_update', 'task_accepted']);
    });
  });

  it('supports task_events cursors (slug, afterId, limit) and prunes when rows exceed MAX_TASK_EVENTS * 2', () => {
    const repo = mkRepo();
    withStateDb(repo, (db) => {
      const e1 = db.appendTaskEvent({ slug: 'a', eventType: 'one', phase: 'STARTED', detail: 'd1' });
      const e2 = db.appendTaskEvent({ slug: 'b', eventType: 'two' });
      const e3 = db.appendTaskEvent({ slug: 'a', eventType: 'three' });
      expect(db.listTaskEvents({ afterId: e1.id }).map((e) => e.id)).toEqual([e2.id, e3.id]);
      expect(db.listTaskEvents({ slug: 'a', afterId: e1.id, limit: 1 }).map((e) => e.id)).toEqual([e3.id]);
      expect(db.listTaskEvents({ order: 'desc', limit: 2 }).map((e) => e.id)).toEqual([e3.id, e2.id]);
      expect(db.listTaskEvents({ slug: 'a', order: 'desc', limit: 1 }).map((e) => e.id)).toEqual([e3.id]);
      expect(db.listTaskEvents({ order: 'asc', limit: 2 }).map((e) => e.id)).toEqual([e1.id, e2.id]);
      expect(db.listTaskEvents({ limit: 0 })).toEqual([]);
    });

    // Bulk-seed 2000 rows directly, then append row 2001 via StateDbHandle to trigger pruning to MAX_TASK_EVENTS.
    const raw = new DatabaseSync(getStateDbPath(repo));
    try {
      raw.exec("DELETE FROM task_events; DELETE FROM sqlite_sequence WHERE name = 'task_events'; BEGIN IMMEDIATE;");
      const stmt = raw.prepare('INSERT INTO task_events (timestamp, slug, event_type, phase, detail) VALUES (?, ?, ?, ?, ?)');
      for (let i = 1; i <= MAX_TASK_EVENTS * 2; i += 1) {
        stmt.run(`2026-11-22T00:00:00.${String(i % 1000).padStart(3, '0')}Z`, 'ring', 'tick', null, `row-${i}`);
      }
      raw.exec('COMMIT');
    } finally {
      raw.close();
    }

    withStateDb(repo, (db) => {
      const latest = db.appendTaskEvent({ slug: 'ring', eventType: 'overflow' });
      expect(latest.id).toBe(MAX_TASK_EVENTS * 2 + 1);
      const remaining = db.listTaskEvents();
      expect(remaining).toHaveLength(MAX_TASK_EVENTS);
      expect(remaining[0]?.id).toBe(MAX_TASK_EVENTS + 2);
      expect(remaining.at(-1)?.id).toBe(MAX_TASK_EVENTS * 2 + 1);
    });
  });
});

describe('ledger_entries, runtime_cache, change marker, and exportLedgerJsonl', () => {
  it('dedups inserts, filters entries, replaces atomically, tracks cache/markers, and exports ordered NDJSON', () => {
    const repo = mkRepo();
    const u1 = makeUsage('u1', { timestamp: '2026-11-22T03:00:00.000Z', slug: 's1', feature: 'f1' });
    const u2 = makeUsage('u2', { timestamp: '2026-11-22T01:00:00.000Z', slug: 's2', feature: 'f2' });
    const l1 = makeLifecycle('l1', { timestamp: '2026-11-22T02:00:00.000Z', slug: 's1', feature: 'f1' });

    expect(exportLedgerJsonl(repo)).toBe('');

    withStateDb(repo, (db) => {
      expect(db.hasUsageEntries()).toBe(false);
      expect(db.insertLedgerEntries([l1])).toBe(1);
      expect(db.hasUsageEntries()).toBe(false);
      expect(db.insertLedgerEntries([u1, u2, l1])).toBe(2);
      expect(db.insertLedgerEntries([u1, makeUsage('u3', { timestamp: '2026-11-22T04:00:00.000Z', slug: 's1', feature: 'f1' })])).toBe(1);
      expect(db.hasUsageEntries()).toBe(true);

      expect(db.listLedgerEntries().map((e) => e.id)).toEqual(['u2', 'l1', 'u1', 'u3']);
      expect(db.listLedgerEntries({ kind: 'lifecycle' }).map((e) => e.id)).toEqual(['l1']);
      expect(db.listLedgerEntries({ slug: 's1', kind: 'usage' }).map((e) => e.id)).toEqual(['u1', 'u3']);
      expect(db.listLedgerEntries({ feature: 'f2' }).map((e) => e.id)).toEqual(['u2']);

      // getLedgerEntry & updateLedgerEntry update payload_json and indexed columns in-place without duplicating rows
      expect(db.getLedgerEntry('unknown-id')).toBeNull();
      expect(db.getLedgerEntry('u1')).toEqual(u1);
      const u1Updated = makeUsage('u1', {
        timestamp: '2026-11-22T03:00:00.000Z',
        slug: 's1-upd',
        feature: 'f1-upd',
        role: 'run-fix',
        rework: true,
        durationMs: 4200,
        verifyDurationMs: 900,
        exitReason: 'completed',
      });
      expect(db.updateLedgerEntry(u1Updated)).toBe(true);
      expect(db.updateLedgerEntry(makeUsage('nonexistent-id'))).toBe(false);
      expect(db.getLedgerEntry('u1')).toEqual(u1Updated);
      expect(db.listLedgerEntries({ slug: 's1-upd', kind: 'usage' }).map((e) => e.id)).toEqual(['u1']);
      expect(db.listLedgerEntries({ feature: 'f1-upd' }).map((e) => e.id)).toEqual(['u1']);
      expect(db.listLedgerEntries({ slug: 's1', kind: 'usage' }).map((e) => e.id)).toEqual(['u3']);
      expect(db.getLedgerEntry('u2')).toEqual(u2);

      // Verify replaceLedgerEntries rolls back cleanly if an invalid entry throws mid-batch.
      const badUsage = makeUsage('bad-circ');
      (badUsage.usage as unknown as Record<string, unknown>)['self'] = badUsage.usage;
      expect(() => db.replaceLedgerEntries([u1, badUsage])).toThrow();
      expect(db.listLedgerEntries().map((e) => e.id)).toEqual(['u2', 'l1', 'u1', 'u3']);

      expect(db.replaceLedgerEntries([u1, l1])).toBe(2);
      expect(db.listLedgerEntries().map((e) => e.id)).toEqual(['l1', 'u1']);

      db.setCache('overview', '{"ok":true}', '2026-11-22T05:00:00.000Z');
      expect(db.getCache('overview')).toBe('{"ok":true}');
      expect(db.getLatestChangeMarker()).toEqual({
        maxEventId: 0,
        latestStatusUpdatedAt: null,
        ledgerCount: 2,
        latestCacheUpdatedAt: '2026-11-22T05:00:00.000Z',
      });
      db.upsertTaskStatus(makeStatus('s1', { updatedAt: '2026-11-22T06:00:00.000Z' }));
      expect(db.getLatestChangeMarker()).toEqual({
        maxEventId: 1,
        latestStatusUpdatedAt: '2026-11-22T06:00:00.000Z',
        ledgerCount: 2,
        latestCacheUpdatedAt: '2026-11-22T05:00:00.000Z',
      });
      expect(db.deleteCache('overview')).toBe(true);
      expect(db.getCache('overview')).toBeNull();

      // setCacheBatch persists multiple rows atomically and supports runInTransaction
      db.setCacheBatch([]);
      db.setCacheBatch([
        { key: 'batch:a', value: 'va', updatedAt: '2026-11-22T07:00:00.000Z' },
        { key: 'batch:b', value: 'vb' },
      ]);
      expect(db.listCacheByPrefix('batch:').map((r) => [r.key, r.value])).toEqual([
        ['batch:a', 'va'],
        ['batch:b', 'vb'],
      ]);
      expect(() => db.setCacheBatch([
        { key: 'batch:rollback', value: 'should-not-stick' },
        { key: 'batch:bad', value: undefined as unknown as string },
      ])).toThrow();
      expect(db.getCache('batch:rollback')).toBeNull();

      db.runInTransaction(() => {
        db.setCacheBatch([{ key: 'batch:tx', value: 'committed' }]);
        db.setMeta('tx-meta', 'ok');
      });
      expect(db.getCache('batch:tx')).toBe('committed');
      expect(db.getMeta('tx-meta')).toBe('ok');
      expect(() => db.runInTransaction(() => {
        db.setCacheBatch([{ key: 'batch:tx-fail', value: 'nope' }]);
        throw new Error('abort tx');
      })).toThrow('abort tx');
      expect(db.getCache('batch:tx-fail')).toBeNull();
    });

    const ndjson = exportLedgerJsonl(repo);
    const parsed = ndjson.trim().split('\n').map((line) => JSON.parse(line) as LedgerEntry);
    expect(parsed.map((e) => e.id)).toEqual(['l1', 'u1']);
  });
});

describe('seedLegacyState and rebuildStateDb', () => {
  it('imports legacy files idempotently, skips unchanged signatures, imports appends, and tolerates corrupt lines', () => {
    const repo = mkRepo();
    const usagePath = path.join(repo, 'docs', 'usage.jsonl');
    const statusDir = path.join(repo, '.crucible-runtime', 'status');
    const statusFile = path.join(statusDir, 'legacy-slug.json');
    fs.mkdirSync(path.dirname(usagePath), { recursive: true });
    fs.mkdirSync(statusDir, { recursive: true });

    const initialUsage = [
      JSON.stringify(makeUsage('u-leg-1')),
      '{corrupt json',
      JSON.stringify({ kind: 'usage', id: '', timestamp: '2026-11-22T00:00:00Z' }),
      JSON.stringify(makeLifecycle('l-leg-1')),
      '',
    ].join('\n');
    fs.writeFileSync(usagePath, initialUsage, 'utf8');
    const initialStatusRaw = JSON.stringify(makeStatus('legacy-slug', { updatedAt: '2026-11-22T01:00:00.000Z', note: 'from json' }));
    fs.writeFileSync(statusFile, initialStatusRaw, 'utf8');
    fs.writeFileSync(path.join(statusDir, 'bad.json'), '{not-valid', 'utf8');

    withStateDb(repo, (db) => {
      const r1 = db.seedLegacyState();
      expect(r1).toEqual({ importedLedgerCount: 2, importedStatusCount: 1, skippedUnchanged: false });
      expect(db.getTaskStatus('legacy-slug')?.note).toBe('from json');
      expect(db.listTaskEvents()).toEqual([]);

      // Second call skips unchanged O(1).
      expect(db.seedLegacyState()).toEqual({ importedLedgerCount: 0, importedStatusCount: 0, skippedUnchanged: true });

      // Newer DB status is NOT overwritten by older status JSON; strictly newer status JSON DOES update.
      db.upsertTaskStatus(makeStatus('legacy-slug', { updatedAt: '2026-11-22T02:00:00.000Z', note: 'db newer' }), false);
      expect(db.seedLegacyState()).toEqual({ importedLedgerCount: 0, importedStatusCount: 0, skippedUnchanged: true });
      expect(db.getTaskStatus('legacy-slug')?.note).toBe('db newer');
      expect(fs.readFileSync(statusFile, 'utf8')).toBe(initialStatusRaw);

      const updatedStatusRaw = JSON.stringify(makeStatus('legacy-slug', { updatedAt: '2026-11-22T03:00:00.000Z', note: 'json newest' }));
      fs.writeFileSync(statusFile, updatedStatusRaw, 'utf8');
      fs.appendFileSync(usagePath, `${JSON.stringify(makeUsage('u-leg-2', { timestamp: '2026-11-22T03:00:00.000Z' }))}\n`, 'utf8');
      const r3 = db.seedLegacyState();
      expect(r3).toEqual({ importedLedgerCount: 1, importedStatusCount: 1, skippedUnchanged: false });
      expect(db.getTaskStatus('legacy-slug')?.note).toBe('json newest');
      expect(fs.readFileSync(statusFile, 'utf8')).toBe(updatedStatusRaw);

      // Force re-scan still deduplicates ledger rows cleanly.
      const r4 = db.seedLegacyState({ force: true });
      expect(r4.skippedUnchanged).toBe(false);
      expect(r4.importedLedgerCount).toBe(0);
    });

    // Legacy usage file remains untouched.
    expect(fs.readFileSync(usagePath, 'utf8').startsWith(initialUsage)).toBe(true);
  });

  it('rebuilds DB from default or explicit usageJsonlPath and preserves existing DB if source path is invalid', () => {
    const repo = mkRepo();
    const altJsonl = path.join(repo, 'custom-export.jsonl');
    const docsUsage = path.join(repo, 'docs', 'usage.jsonl');
    const statusDir = path.join(repo, '.crucible-runtime', 'status');
    fs.mkdirSync(path.dirname(docsUsage), { recursive: true });
    fs.mkdirSync(statusDir, { recursive: true });

    fs.writeFileSync(docsUsage, `${JSON.stringify(makeUsage('u-def'))}\n`, 'utf8');
    fs.writeFileSync(altJsonl, `${JSON.stringify(makeUsage('u-alt'))}\n${JSON.stringify(makeLifecycle('l-alt'))}\n`, 'utf8');
    fs.writeFileSync(path.join(statusDir, 't1.json'), JSON.stringify(makeStatus('t1')), 'utf8');

    const rebuiltDefault = rebuildStateDb(repo);
    expect(rebuiltDefault).toEqual({ dbPath: getStateDbPath(repo), importedStatusCount: 1, importedLedgerCount: 1 });

    // Invalid explicit path fails before wiping the current DB.
    expect(() => rebuildStateDb(repo, { usageJsonlPath: path.join(repo, 'missing.jsonl') })).toThrow();
    withStateDb(repo, (db) => {
      expect(db.listLedgerEntries().map((e) => e.id)).toEqual(['u-def']);
    });

    const rebuiltExplicit = rebuildStateDb(repo, { usageJsonlPath: altJsonl, includeStatusJson: false });
    expect(rebuiltExplicit).toEqual({ dbPath: getStateDbPath(repo), importedStatusCount: 0, importedLedgerCount: 2 });
    withStateDb(repo, (db) => {
      expect(db.listLedgerEntries().map((e) => e.id)).toEqual(['u-alt', 'l-alt']);
      expect(db.listTaskStatuses()).toEqual([]);
    });
  });

  it('refuses destructive rebuildStateDb without legacy usage source or --force, allows corrupted DB rebuild, and honors CLI --force', async () => {
    // 1. SQLite-only ledger rows + missing docs/usage.jsonl throws even if legacy status JSON exists
    const repo = mkRepo();
    const statusDir = path.join(repo, '.crucible-runtime', 'status');
    fs.mkdirSync(statusDir, { recursive: true });
    fs.writeFileSync(path.join(statusDir, 't-only.json'), JSON.stringify(makeStatus('t-only')), 'utf8');
    withStateDb(repo, (db) => {
      db.insertLedgerEntries([makeUsage('sqlite-only-1')]);
    });
    expect(() => rebuildStateDb(repo)).toThrow(/Refusing to wipe SQLite-only ledger data.*crucible cost export.*--force/);
    withStateDb(repo, (db) => {
      expect(db.listLedgerEntries().map((e) => e.id)).toEqual(['sqlite-only-1']);
    });

    // CLI without --force rejects and preserves SQLite data; --help advertises --force; CLI --force succeeds
    let helpOut = '';
    expect(await runCli(['--help'], { writeOut: (s) => { helpOut += s; } })).toBe(0);
    expect(helpOut).toContain('state rebuild [--from-jsonl <path>] [--force]');
    await expect(runCli(['state', 'rebuild', '--repo', repo])).rejects.toThrow(/Refusing to wipe SQLite-only ledger data/);
    withStateDb(repo, (db) => {
      expect(db.listLedgerEntries().map((e) => e.id)).toEqual(['sqlite-only-1']);
    });
    let cliOut = '';
    expect(await runCli(['state', 'rebuild', '--force', '--repo', repo], { writeOut: (s) => { cliOut += s; } })).toBe(0);
    expect(cliOut).toContain('Rebuilt state DB:');
    withStateDb(repo, (db) => {
      expect(db.listLedgerEntries()).toEqual([]);
      expect(db.getTaskStatus('t-only')).not.toBeNull();
    });

    // 2. Empty readable DB with no legacy restore source at all also refuses without --force
    const emptyRepo = mkRepo();
    withStateDb(emptyRepo, () => undefined);
    expect(() => rebuildStateDb(emptyRepo)).toThrow(/no legacy restore source exists.*--force/);
    expect(rebuildStateDb(emptyRepo, { force: true })).toEqual({
      dbPath: getStateDbPath(emptyRepo),
      importedStatusCount: 0,
      importedLedgerCount: 0,
    });

    // 3. Genuinely corrupted/unreadable DB file rebuilds cleanly without --force
    const corruptRepo = mkRepo();
    const corruptDbPath = getStateDbPath(corruptRepo);
    fs.mkdirSync(path.dirname(corruptDbPath), { recursive: true });
    fs.writeFileSync(corruptDbPath, 'not-a-valid-sqlite-database', 'utf8');
    expect(rebuildStateDb(corruptRepo)).toEqual({
      dbPath: corruptDbPath,
      importedStatusCount: 0,
      importedLedgerCount: 0,
    });
  });
});

describe('concurrent WAL multi-handle and cross-process writes', () => {
  it('completes interleaved handle writes and child-process SQLite writes without SQLITE_BUSY', async () => {
    const repo = mkRepo();
    const h1 = openStateDb(repo);
    const h2 = openStateDb(repo);
    try {
      for (let i = 0; i < 15; i += 1) {
        h1.appendTaskEvent({ slug: 'c1', eventType: `h1-${i}` });
        h2.appendTaskEvent({ slug: 'c2', eventType: `h2-${i}` });
      }
      h1.insertLedgerEntries([makeUsage('cu-1')]);
      h2.insertLedgerEntries([makeUsage('cu-2')]);
    } finally {
      h1.close();
      h2.close();
    }

    const dbPath = getStateDbPath(repo);
    const workerScript = [
      "import { DatabaseSync } from 'node:sqlite';",
      'const { DB_PATH, TAG } = process.env;',
      'const db = new DatabaseSync(DB_PATH, { timeout: 5000 });',
      "db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL;');",
      "const stmt = db.prepare('INSERT INTO task_events (timestamp, slug, event_type, phase, detail) VALUES (?, ?, ?, ?, ?)');",
      'for (let i = 0; i < 20; i += 1) {',
      '  stmt.run(new Date().toISOString(), TAG, `worker-${i}`, null, null);',
      '}',
      'db.close();',
    ].join('\n');

    const runWorker = (tag: string): Promise<void> => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', workerScript], {
        cwd: repo,
        env: { ...process.env, DB_PATH: dbPath, TAG: tag },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      let stderr = '';
      child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
      child.on('error', reject);
      child.on('exit', (code) => {
        if (code === 0) resolve();
        else reject(new Error(`worker ${tag} exited ${code}: ${stderr}`));
      });
    });

    await Promise.all([runWorker('p-1'), runWorker('p-2')]);

    withStateDb(repo, (db) => {
      expect(db.listTaskEvents()).toHaveLength(70);
      expect(db.listLedgerEntries().map((e) => e.id)).toEqual(['cu-1', 'cu-2']);
    });
  });

  it('migrates legacy v1 task_status tables idempotently, preserves readonly reads, and round-trips telemetry fields', () => {
    const repo = mkRepo();
    const dbPath = getStateDbPath(repo);
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const raw = new DatabaseSync(dbPath);
    try {
      raw.exec(`
        CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
        CREATE TABLE task_status (
          slug TEXT PRIMARY KEY, phase TEXT NOT NULL, base_ref TEXT, head_sha TEXT, verified_sha TEXT,
          verify_passed INTEGER, verify_attempts INTEGER NOT NULL DEFAULT 0, last_conversation_id TEXT,
          initial_head_sha TEXT, verification_json TEXT, note TEXT NOT NULL, started_at TEXT, updated_at TEXT NOT NULL
        );
        CREATE TABLE ledger_entries (
          id TEXT PRIMARY KEY, kind TEXT NOT NULL, timestamp TEXT NOT NULL, slug TEXT NOT NULL, feature TEXT NOT NULL,
          role TEXT, provider TEXT, model TEXT, billing TEXT, rework INTEGER, event TEXT, payload_json TEXT NOT NULL
        );
        CREATE TABLE task_events (
          id INTEGER PRIMARY KEY AUTOINCREMENT, timestamp TEXT NOT NULL, slug TEXT NOT NULL,
          event_type TEXT NOT NULL, phase TEXT, detail TEXT
        );
        CREATE TABLE runtime_cache (key TEXT PRIMARY KEY, value_text TEXT NOT NULL, updated_at TEXT NOT NULL);
        PRAGMA user_version = 1;
      `);
      raw.prepare(
        `INSERT INTO task_status (slug, phase, head_sha, verified_sha, verify_passed, verify_attempts, note, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run('legacy-v1', 'STARTED', 'sha1', null, null, 0, 'legacy row', '2026-11-22T01:00:00.000Z');
    } finally {
      raw.close();
    }

    withStateDb(repo, (ro) => {
      expect(ro.getTaskStatus('legacy-v1')).toEqual(makeStatus('legacy-v1', { headSha: 'sha1', note: 'legacy row' }));
    }, { readonly: true });

    const telemetryStatus = makeStatus('tele-task', {
      phase: 'VERIFY_FAILED',
      resumeCount: 2,
      lastExitReason: 'breaker',
      lastLogPath: '.crucible-runtime/forge-logs/tele-task.log',
    });
    withStateDb(repo, (db) => {
      expect(db.getTaskStatus('legacy-v1')).toEqual(makeStatus('legacy-v1', { headSha: 'sha1', note: 'legacy row' }));
      db.upsertTaskStatus(makeStatus('min-omit', { resumeCount: 0 }));
      db.upsertTaskStatus(telemetryStatus);
      expect(db.getTaskStatus('min-omit')).toEqual(makeStatus('min-omit'));
      expect(db.getTaskStatus('tele-task')).toEqual(telemetryStatus);
    });

    const statusJsonPath = path.join(repo, '.crucible-runtime', 'status', 'json-tele.json');
    fs.mkdirSync(path.dirname(statusJsonPath), { recursive: true });
    fs.writeFileSync(statusJsonPath, JSON.stringify({
      ...makeStatus('json-tele', { resumeCount: 1, lastExitReason: 'timeout', lastLogPath: '.crucible-runtime/forge-logs/json-tele.log' }),
      verifyAttempts: 3, effortExcludedFailures: 2,
    }), 'utf8');
    withStateDb(repo, (db) => {
      db.seedLegacyState({ includeStatusJson: true });
      expect(db.getTaskStatus('json-tele')).toEqual(makeStatus('json-tele', {
        verifyAttempts: 3, effortExcludedFailures: 2,
        resumeCount: 1,
        lastExitReason: 'timeout',
        lastLogPath: '.crucible-runtime/forge-logs/json-tele.log',
      }));
    });

    const verifyRaw = new DatabaseSync(dbPath);
    try {
      expect(verifyRaw.prepare('PRAGMA user_version').get()?.['user_version']).toBe(STATE_DB_SCHEMA_VERSION);
      const colNames = (verifyRaw.prepare('PRAGMA table_info(task_status)').all() as Array<{ name: string }>).map((c) => c.name);
      expect(colNames).toEqual(expect.arrayContaining(['resume_count', 'last_exit_reason', 'last_log_path']));
      const woColNames = (verifyRaw.prepare('PRAGMA table_info(work_orders)').all() as Array<{ name: string }>).map((c) => c.name);
      expect(woColNames).toEqual(expect.arrayContaining(['attachment_ids_json', 'session_id']));
    } finally {
      verifyRaw.close();
    }
  });

  it('skips BEGIN IMMEDIATE in seedLegacyState and empty setCacheBatch when unchanged', () => {
    const repo = mkRepo();
    const usagePath = path.join(repo, 'docs', 'usage.jsonl');
    const statusDir = path.join(repo, '.crucible-runtime', 'status');
    const statusFile = path.join(statusDir, 'lock-task.json');
    fs.mkdirSync(path.dirname(usagePath), { recursive: true });
    fs.mkdirSync(statusDir, { recursive: true });
    fs.writeFileSync(usagePath, `${JSON.stringify(makeUsage('u-lock-1'))}\n`, 'utf8');
    fs.writeFileSync(statusFile, JSON.stringify(makeStatus('lock-task', { updatedAt: '2026-11-22T01:00:00.000Z' })), 'utf8');

    withStateDb(repo, (db) => {
      expect(db.seedLegacyState()).toEqual({ importedLedgerCount: 1, importedStatusCount: 1, skippedUnchanged: false });
      db.upsertTaskStatus(makeStatus('lock-task', { updatedAt: '2026-11-22T02:00:00.000Z', note: 'db newer' }), false);
    });

    const db = openStateDb(repo, { busyTimeoutMs: 50 });
    const holder = new DatabaseSync(getStateDbPath(repo), { timeout: 50 });
    try {
      holder.exec('BEGIN IMMEDIATE');
      // Unchanged ledger + older status JSON + empty batch must not enter BEGIN IMMEDIATE
      expect(db.seedLegacyState()).toEqual({ importedLedgerCount: 0, importedStatusCount: 0, skippedUnchanged: true });
      expect(() => db.setCacheBatch([])).not.toThrow();

      // Negative control: appending a new ledger entry or newer status JSON requires BEGIN IMMEDIATE -> SQLITE_BUSY
      fs.appendFileSync(usagePath, `${JSON.stringify(makeUsage('u-lock-2'))}\n`, 'utf8');
      expect(() => db.seedLegacyState()).toThrow(/database is locked|SQLITE_BUSY/i);

      holder.exec('ROLLBACK');
      expect(db.seedLegacyState()).toEqual({ importedLedgerCount: 1, importedStatusCount: 0, skippedUnchanged: false });

      holder.exec('BEGIN IMMEDIATE');
      fs.writeFileSync(statusFile, JSON.stringify(makeStatus('lock-task', { updatedAt: '2026-11-22T03:00:00.000Z', note: 'json newer' })), 'utf8');
      expect(() => db.seedLegacyState()).toThrow(/database is locked|SQLITE_BUSY/i);

      holder.exec('ROLLBACK');
      expect(db.seedLegacyState()).toEqual({ importedLedgerCount: 0, importedStatusCount: 1, skippedUnchanged: false });
      expect(db.getTaskStatus('lock-task')?.note).toBe('json newer');
    } finally {
      try { if (holder.isTransaction) holder.exec('ROLLBACK'); } catch { /* ignore */ }
      holder.close();
      db.close();
    }
  });
});

describe('lifecycle_action_claims migration, exclusivity, finalization, and retention', () => {
  it('migrates v2 DB idempotently to v3 with lifecycle_action_claims', () => {
    const repo = mkRepo();
    const dbPath = getStateDbPath(repo);
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const raw = new DatabaseSync(dbPath);
    try {
      raw.exec(`
        CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
        CREATE TABLE task_status (
          slug TEXT PRIMARY KEY, phase TEXT NOT NULL, base_ref TEXT, head_sha TEXT, verified_sha TEXT,
          verify_passed INTEGER, verify_attempts INTEGER NOT NULL DEFAULT 0, last_conversation_id TEXT,
          initial_head_sha TEXT, resume_count INTEGER NOT NULL DEFAULT 0, last_exit_reason TEXT, last_log_path TEXT,
          verification_json TEXT, note TEXT NOT NULL, started_at TEXT, updated_at TEXT NOT NULL
        );
        CREATE TABLE ledger_entries (
          id TEXT PRIMARY KEY, kind TEXT NOT NULL, timestamp TEXT NOT NULL, slug TEXT NOT NULL, feature TEXT NOT NULL,
          role TEXT, provider TEXT, model TEXT, billing TEXT, rework INTEGER, event TEXT, payload_json TEXT NOT NULL
        );
        CREATE TABLE task_events (
          id INTEGER PRIMARY KEY AUTOINCREMENT, timestamp TEXT NOT NULL, slug TEXT NOT NULL,
          event_type TEXT NOT NULL, phase TEXT, detail TEXT
        );
        CREATE TABLE runtime_cache (key TEXT PRIMARY KEY, value_text TEXT NOT NULL, updated_at TEXT NOT NULL);
        CREATE TABLE orchestrator_items (
          id TEXT PRIMARY KEY, slug TEXT NOT NULL, title TEXT NOT NULL, request_text TEXT NOT NULL,
          source_chat_id TEXT, complexity TEXT NOT NULL, stage TEXT NOT NULL,
          scope_globs_json TEXT NOT NULL, depends_on_json TEXT NOT NULL, gate_policy_json TEXT NOT NULL,
          priority INTEGER NOT NULL DEFAULT 0, active_session_id TEXT, spec_path TEXT, blocked_reason TEXT,
          created_at TEXT NOT NULL, updated_at TEXT NOT NULL
        );
        CREATE TABLE orchestrator_sessions (
          id TEXT PRIMARY KEY, item_id TEXT NOT NULL, slug TEXT NOT NULL, lane TEXT NOT NULL,
          status TEXT NOT NULL, claimed_scopes_json TEXT NOT NULL, worker_ref TEXT,
          started_at TEXT NOT NULL, ended_at TEXT, note TEXT
        );
        PRAGMA user_version = 2;
      `);
      raw.prepare('INSERT INTO meta (key, value, updated_at) VALUES (?, ?, ?)').run('keep-v2', 'ok', '2026-12-01T00:00:00.000Z');
    } finally {
      raw.close();
    }

    withStateDb(repo, (db) => {
      expect(db.getMeta('keep-v2')).toBe('ok');
      expect(db.listLifecycleActionClaims()).toEqual([]);
    });
    // Re-opening stays idempotent.
    withStateDb(repo, (db) => {
      expect(db.getMeta('keep-v2')).toBe('ok');
    });
    const check = new DatabaseSync(dbPath);
    try {
      expect(check.prepare('PRAGMA user_version').get()?.['user_version']).toBe(STATE_DB_SCHEMA_VERSION);
      const tables = (check.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((r) => r.name);
      expect(tables).toContain('lifecycle_action_claims');
      expect(tables).toContain('work_orders');
      expect(tables).toContain('product_rulings');
      expect(tables).toContain('protocol_messages');
      expect(tables).toContain('execution_spans');
      expect(tables).toContain('session_attachments');
      expect(tables).toContain('ontology_playbook_entries');
      expect(tables).toContain('trial_records');
      expect(tables).toContain('discard_records');
    } finally {
      check.close();
    }
  });

  it('enforces exclusive CLAIMED/UNCERTAIN conflict checks, updates completedAt, orders deterministically, and survives task_events pruning', () => {
    const repo = mkRepo();
    withStateDb(repo, (db) => {
      const c1 = db.claimLifecycleAction({
        claimId: 'claim-1',
        actionKey: 'cleanup:alpha',
        actionKind: 'cleanup-orphan-worktree',
        targetRef: 'alpha',
        triggerSource: 'verify',
        evidenceJson: '{"dotGit":"absent"}',
        now: '2026-12-20T00:00:01.000Z',
      });
      expect(c1.claimed).toBe(true);
      expect(c1.claim.status).toBe('CLAIMED');
      expect(c1.claim.completedAt).toBeNull();
      expectPlainProtos([c1.claim]);

      // Second CLAIMED attempt conflicts without inserting a row.
      const dupClaim = db.claimLifecycleAction({
        claimId: 'claim-dup',
        actionKey: 'cleanup:alpha',
        actionKind: 'cleanup-orphan-worktree',
        targetRef: 'alpha',
        triggerSource: 'accept',
        now: '2026-12-20T00:00:02.000Z',
      });
      expect(dupClaim.claimed).toBe(false);
      if (!dupClaim.claimed) expect(dupClaim.conflict.claimId).toBe('claim-1');
      expect(db.listLifecycleActionClaims({ actionKey: 'cleanup:alpha' })).toHaveLength(1);

      // Finalizing to UNCERTAIN keeps completedAt null and still blocks replay.
      const unc = db.finalizeLifecycleActionClaim('claim-1', 'UNCERTAIN', 'crash mid-rm', '2026-12-20T00:00:03.000Z');
      expect(unc?.status).toBe('UNCERTAIN');
      expect(unc?.completedAt).toBeNull();
      expect(unc?.detail).toBe('crash mid-rm');
      expect(db.claimLifecycleAction({
        actionKey: 'cleanup:alpha',
        actionKind: 'cleanup-orphan-worktree',
        targetRef: 'alpha',
        triggerSource: 'discard',
        now: '2026-12-20T00:00:04.000Z',
      }).claimed).toBe(false);

      // Missing claimId returns null; finalizing to FAILED/COMPLETED sets completedAt and unblocks.
      expect(db.finalizeLifecycleActionClaim('missing-id', 'FAILED')).toBeNull();
      const failed = db.finalizeLifecycleActionClaim('claim-1', 'FAILED', 'aborted', '2026-12-20T00:00:05.000Z');
      expect(failed?.completedAt).toBe('2026-12-20T00:00:05.000Z');

      const c2 = db.claimLifecycleAction({
        claimId: 'claim-2',
        actionKey: 'cleanup:alpha',
        actionKind: 'cleanup-orphan-worktree',
        targetRef: 'alpha',
        triggerSource: 'orchestrate',
        initialStatus: 'COMPLETED',
        now: '2026-12-20T00:00:06.000Z',
      });
      expect(c2.claimed).toBe(true);
      expect(c2.claim.status).toBe('COMPLETED');
      expect(c2.claim.completedAt).toBe('2026-12-20T00:00:06.000Z');

      // Deterministic ordering (created_at ASC, rowid ASC) and filters.
      db.claimLifecycleAction({
        claimId: 'claim-3',
        actionKey: 'other:beta',
        actionKind: 'orchestrator-auto-recover',
        targetRef: 'beta',
        triggerSource: 'orchestrate',
        initialStatus: 'COMPLETED',
        now: '2026-12-20T00:00:01.000Z',
      });
      expect(db.listLifecycleActionClaims().map((c) => c.claimId)).toEqual(['claim-1', 'claim-3', 'claim-2']);
      expect(db.listLifecycleActionClaims({ targetRef: 'alpha', status: 'COMPLETED' }).map((c) => c.claimId)).toEqual(['claim-2']);
      expect(db.listLifecycleActionClaims({ actionKind: 'orchestrator-auto-recover' }).map((c) => c.claimId)).toEqual(['claim-3']);
      expect(db.listLifecycleActionClaims({ limit: 0 })).toEqual([]);
      expect(db.listLifecycleActionClaims({ limit: 2 }).map((c) => c.claimId)).toEqual(['claim-1', 'claim-3']);
    });

    // Overflow task_events past MAX_TASK_EVENTS * 2 and assert lifecycle_action_claims is untouched.
    const raw = new DatabaseSync(getStateDbPath(repo));
    try {
      raw.exec("BEGIN IMMEDIATE;");
      const stmt = raw.prepare('INSERT INTO task_events (timestamp, slug, event_type, phase, detail) VALUES (?, ?, ?, ?, ?)');
      for (let i = 1; i <= MAX_TASK_EVENTS * 2; i += 1) {
        stmt.run(`2026-12-20T01:00:00.${String(i % 1000).padStart(3, '0')}Z`, 'noise', 'tick', null, `row-${i}`);
      }
      raw.exec('COMMIT');
    } finally {
      raw.close();
    }
    withStateDb(repo, (db) => {
      db.appendTaskEvent({ slug: 'noise', eventType: 'overflow' });
      expect(db.listTaskEvents()).toHaveLength(MAX_TASK_EVENTS);
      expect(db.listLifecycleActionClaims().map((c) => c.claimId)).toEqual(['claim-1', 'claim-3', 'claim-2']);
    });
  });

  it('migrates persisted v6 legacy phase, stage, work order status, protocol kind, and ledger role/event values idempotently to v7', () => {
    const repo = mkRepo();
    withStateDb(repo, () => {});
    const dbPath = getStateDbPath(repo);
    const raw = new DatabaseSync(dbPath);
    try {
      raw.exec(`
        PRAGMA user_version = 6;
        INSERT INTO task_status (slug, phase, verify_attempts, note, updated_at)
        VALUES ('t-1', 'SURGEON_RUNNING', 0, 'legacy', '2026-12-23T00:00:00.000Z'),
               ('t-2', 'BLIND_ACTION_NEEDED', 0, 'legacy', '2026-12-23T00:00:00.000Z');
        INSERT INTO execution_spans (span_id, work_order_id, revision, actor, stage, status, started_at, input_tokens, cached_tokens, output_tokens, cost_jpy, attempt_no)
        VALUES ('s-1', 't-1', 1, 'A', 'forge', 'PASSED', '2026-12-23T00:00:00.000Z', 0, 0, 0, 0, 1),
               ('s-2', 't-1', 1, 'Q', 'blind_diff', 'PASSED', '2026-12-23T00:00:01.000Z', 0, 0, 0, 0, 1),
               ('s-3', 't-1', 1, 'R', 'o_inspect', 'PASSED', '2026-12-23T00:00:02.000Z', 0, 0, 0, 0, 1);
        INSERT INTO work_orders (id, revision, title, purpose, acceptance_criteria_json, domain_ids_json, public_contracts_json, depends_on_json, non_goals_json, status, baseline_hash, physical_scope_json, complexity, attachment_ids_json, created_at, updated_at)
        VALUES ('wo-1', 1, 'Legacy', 'p', '[]', '["core-harness"]', '[]', '[]', '[]', 'HOLD', 'hash', '[]', 'simple', '[]', '2026-12-23T00:00:00.000Z', '2026-12-23T00:00:00.000Z');
        INSERT INTO protocol_messages (id, kind, work_order_id, revision, status, payload_json, created_at, updated_at)
        VALUES ('pm-1', 'quality_verdict', 'wo-1', 1, 'OPEN', '{}', '2026-12-23T00:00:00.000Z', '2026-12-23T00:00:00.000Z'),
               ('pm-2', 'candidate_submission', 'wo-1', 1, 'OPEN', '{}', '2026-12-23T00:00:01.000Z', '2026-12-23T00:00:01.000Z');
        INSERT INTO ledger_entries (id, kind, timestamp, slug, feature, role, event, payload_json)
        VALUES ('le-1', 'usage', '2026-12-23T00:00:00.000Z', 't-1', 'feat', 'forge', NULL, '{"id":"le-1","kind":"usage","timestamp":"2026-12-23T00:00:00.000Z","slug":"t-1","feature":"feat","role":"forge","provider":"agy","model":"m","billing":"subscription","rework":false,"usage":{"inputTokens":1,"cachedInputTokens":0,"outputTokens":1}}'),
               ('le-2', 'lifecycle', '2026-12-23T00:00:01.000Z', 't-1', 'feat', NULL, 'discard', '{"id":"le-2","kind":"lifecycle","timestamp":"2026-12-23T00:00:01.000Z","slug":"t-1","feature":"feat","event":"discard"}');
      `);
    } finally {
      raw.close();
    }

    // Run twice to assert idempotency.
    for (let i = 0; i < 2; i += 1) {
      withStateDb(repo, (db) => {
        expect(db.getTaskStatus('t-1')?.phase).toBe('WORKER_RUNNING');
        expect(db.getTaskStatus('t-2')?.phase).toBe('REVIEW_ACTION_NEEDED');
        expect(db.listExecutionSpans({ workOrderId: 't-1' }).map((s) => s.stage)).toEqual(['run', 'review_diff', 'coord_inspect']);
        expect(db.getWorkOrder('wo-1')?.status).toBe('PAUSED');
        expect(db.getProtocolMessage('pm-1')?.kind).toBe('review_result');
        expect(db.getProtocolMessage('pm-2')?.kind).toBe('review_submission');
        const le1 = db.getLedgerEntry('le-1');
        const le2 = db.getLedgerEntry('le-2');
        expect(le1?.kind === 'usage' ? le1.role : null).toBe('run');
        expect(le2?.kind === 'lifecycle' ? le2.event : null).toBe('cancel');
      });
    }
  });

  it('upgrades v7 DB to v8 with ontology_playbook_entries CRUD and tolerates missing table in readonly mode', () => {
    const repo = mkRepo();
    const dbPath = getStateDbPath(repo);
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const raw = new DatabaseSync(dbPath);
    try {
      raw.exec(`
        CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
        PRAGMA user_version = 7;
      `);
    } finally {
      raw.close();
    }

    // Readonly against a pre-v8 DB without ontology_playbook_entries returns [] without throwing.
    withStateDb(repo, (ro) => {
      expect(ro.listOntologyPlaybookEntries()).toEqual([]);
      expect(ro.removeOntologyPlaybookEntries({ ref: 'missing' })).toBe(0);
    }, { readonly: true });

    // Writable open upgrades to v8 and supports upsert/update/filter/remove.
    withStateDb(repo, (db) => {
      expect(db.upsertOntologyPlaybookEntry({
        domainId: 'core-harness',
        kind: 'DEAD_END',
        ref: 'task-x',
        summary: 'Initial failure',
        updatedAt: '2026-12-24T01:00:00.000Z',
      })).toBe(true);
      expect(db.upsertOntologyPlaybookEntry({
        domainId: 'core-harness',
        kind: 'DEAD_END',
        ref: 'task-x',
        summary: 'Updated failure',
        updatedAt: '2026-12-24T02:00:00.000Z',
      })).toBe(true);
      expect(db.upsertOntologyPlaybookEntry({
        domainId: 'core-harness',
        kind: 'WORKED',
        ref: 'task-x',
        summary: 'Later worked',
        updatedAt: '2026-12-24T03:00:00.000Z',
      })).toBe(true);
      expect(db.upsertOntologyPlaybookEntry({
        domainId: 'ui-extension',
        kind: 'DEAD_END',
        ref: 'task-y',
        summary: 'UI dead end',
        updatedAt: '2026-12-24T04:00:00.000Z',
      })).toBe(true);

      const coreAll = db.listOntologyPlaybookEntries({ domainId: 'core-harness' });
      expect(coreAll.map((r) => [r.kind, r.ref, r.summary])).toEqual([
        ['WORKED', 'task-x', 'Later worked'],
        ['DEAD_END', 'task-x', 'Updated failure'],
      ]);
      expect(db.listOntologyPlaybookEntries({ kind: 'DEAD_END' }).map((r) => r.domainId)).toEqual(['ui-extension', 'core-harness']);
      expect(db.removeOntologyPlaybookEntries({ domainId: 'core-harness', ref: 'task-x', kind: 'WORKED' })).toBe(1);
      expect(db.removeOntologyPlaybookEntries({ ref: 'task-x' })).toBe(1);
      expect(db.listOntologyPlaybookEntries().map((r) => r.ref)).toEqual(['task-y']);
    });

    const check = new DatabaseSync(dbPath);
    try {
      expect(check.prepare('PRAGMA user_version').get()?.['user_version']).toBe(STATE_DB_SCHEMA_VERSION);
    } finally {
      check.close();
    }
  });

  it('upgrades v8 DB to v9 with trial_records and discard_records CRUD and readonly safety', () => {
    const repo = mkRepo();
    const dbPath = getStateDbPath(repo);
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const raw = new DatabaseSync(dbPath);
    try {
      raw.exec(`
        CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
        PRAGMA user_version = 8;
      `);
    } finally {
      raw.close();
    }

    withStateDb(repo, (ro) => {
      expect(ro.getTrialRecord('t-1')).toBeNull();
      expect(ro.listTrialRecords()).toEqual([]);
      expect(ro.listDiscardRecords()).toEqual([]);
    }, { readonly: true });

    withStateDb(repo, (db) => {
      const sampleTrial = {
        slug: 't-1',
        baseRef: 'main',
        baseSha: 'aaa',
        candidateSha: 'bbb',
        mergedCommitSha: null,
        deterministicPassed: true,
        overallRecommendation: 'APPROVE',
        canMerge: true,
        pendingEvaluators: [],
        evaluatorResults: [],
        createdAt: '2026-12-24T01:00:00.000Z',
        updatedAt: '2026-12-24T01:00:00.000Z',
      };
      db.upsertTrialRecord({
        slug: 't-1',
        overallRecommendation: 'APPROVE',
        mergedCommitSha: null,
        pendingEvaluators: [],
        payloadJson: JSON.stringify(sampleTrial),
        reportMd: '# Trial t-1',
        createdAt: sampleTrial.createdAt,
        updatedAt: sampleTrial.updatedAt,
      });
      expect(db.getTrialRecord('t-1')?.overallRecommendation).toBe('APPROVE');
      expect(db.listTrialRecords().map((r) => r.slug)).toEqual(['t-1']);
      expect(db.deleteTrialRecord('t-1')).toBe(true);
      expect(db.getTrialRecord('t-1')).toBeNull();

      db.insertDiscardRecord({
        slug: 'd-1',
        kind: 'discard',
        reason: 'Bad design',
        changedFiles: ['src/a.ts'],
        feature: 'core',
        subsystem: null,
        candidateCommitSha: 'ccc',
        revertedCommitSha: null,
        reportPath: '.crucible-runtime/discards/d-1.md',
        reportMd: '# Discard d-1',
        createdAt: '2026-12-24T02:00:00.000Z',
      });
      db.insertDiscardRecord({
        slug: 'd-2',
        kind: 'revert',
        reason: 'Regression',
        changedFiles: ['src/b.ts'],
        feature: null,
        subsystem: null,
        candidateCommitSha: null,
        revertedCommitSha: 'ddd',
        reportPath: '.crucible-runtime/discards/d-2.md',
        reportMd: '# Revert d-2',
        createdAt: '2026-12-24T03:00:00.000Z',
      });
      expect(db.listDiscardRecords().map((r) => r.slug)).toEqual(['d-2', 'd-1']);
      expect(db.listDiscardRecords({ kind: 'discard' }).map((r) => r.slug)).toEqual(['d-1']);
      expect(db.listDiscardRecords({ slug: 'd-2' }).map((r) => r.revertedCommitSha)).toEqual(['ddd']);
      expect(db.listDiscardRecords({ limit: 1 }).map((r) => r.slug)).toEqual(['d-2']);
    });

    const check = new DatabaseSync(dbPath);
    try {
      expect(check.prepare('PRAGMA user_version').get()?.['user_version']).toBe(STATE_DB_SCHEMA_VERSION);
    } finally {
      check.close();
    }
  });

  it('migrates v9 DB idempotently to v10 with integration_batches and orchestrator_items columns', () => {
    const repo = mkRepo();
    const dbPath = getStateDbPath(repo);
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const raw = new DatabaseSync(dbPath);
    try {
      raw.exec(`
        CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
        CREATE TABLE orchestrator_items (
          id TEXT PRIMARY KEY, slug TEXT NOT NULL, title TEXT NOT NULL, request_text TEXT NOT NULL,
          source_chat_id TEXT, complexity TEXT NOT NULL, stage TEXT NOT NULL,
          scope_globs_json TEXT NOT NULL, depends_on_json TEXT NOT NULL, gate_policy_json TEXT NOT NULL,
          priority INTEGER NOT NULL DEFAULT 0, active_session_id TEXT, spec_path TEXT, blocked_reason TEXT,
          created_at TEXT NOT NULL, updated_at TEXT NOT NULL
        );
        PRAGMA user_version = 9;
      `);
    } finally {
      raw.close();
    }

    withStateDb(repo, (ro) => {
      expect(ro.getIntegrationBatch('b-missing')).toBeNull();
      expect(ro.getActiveIntegrationBatchForChat('s-1')).toBeNull();
      expect(ro.listIntegrationBatches({ includeTerminal: true })).toEqual([]);
    }, { readonly: true });

    withStateDb(repo, (db) => {
      db.upsertIntegrationBatch({
        batchId: 'b-12345678',
        chatSessionId: 's-1',
        chatWorktreeSlug: 'chat-s-1',
        stagingSlug: 'stage-b-12345678',
        stagingBranch: 'crucible/stage-b-12345678',
        baseCommitSha: 'aaa',
        status: 'STAGING',
        stagedSlugs: ['wo-a'],
        integrationHeadSha: 'bbb',
        triageAttempts: 0,
        failureReason: null,
        createdAt: '2026-12-24T01:00:00.000Z',
        updatedAt: '2026-12-24T01:05:00.000Z',
      });
      expect(db.getActiveIntegrationBatchForChat('s-1')?.batchId).toBe('b-12345678');
      expect(db.getIntegrationBatch('b-12345678')?.stagedSlugs).toEqual(['wo-a']);
      db.upsertOrchestratorItem({
        id: 'orch_1',
        slug: 'wo-a',
        title: 'Task A',
        requestText: 'Req A',
        sourceChatId: 's-1',
        complexity: 'simple',
        stage: 'STAGED',
        scopeGlobs: ['src/a.ts'],
        dependsOn: [],
        gatePolicy: { designApproval: 'auto', mergeApproval: 'auto' },
        priority: 0,
        activeSessionId: null,
        specPath: 'specs/wo-a.md',
        blockedReason: null,
        integrationBatchId: 'b-12345678',
        targetBranch: 'crucible/chat-s-1',
        createdAt: '2026-12-24T01:00:00.000Z',
        updatedAt: '2026-12-24T01:05:00.000Z',
      });
      expect(db.getOrchestratorItem('orch_1')?.integrationBatchId).toBe('b-12345678');
      expect(db.getOrchestratorItem('orch_1')?.targetBranch).toBe('crucible/chat-s-1');
      db.upsertIntegrationBatch({
        ...db.getIntegrationBatch('b-12345678')!,
        status: 'PROMOTED',
        updatedAt: '2026-12-24T01:10:00.000Z',
      });
      expect(db.getActiveIntegrationBatchForChat('s-1')).toBeNull();
      expect(db.listIntegrationBatches({ chatSessionId: 's-1', includeTerminal: true })).toHaveLength(1);
    });

    const check = new DatabaseSync(dbPath);
    try {
      expect(check.prepare('PRAGMA user_version').get()?.['user_version']).toBe(STATE_DB_SCHEMA_VERSION);
      const cols = (check.prepare('PRAGMA table_info(orchestrator_items)').all() as Array<{ name: string }>).map((c) => c.name);
      expect(cols).toEqual(expect.arrayContaining(['integration_batch_id', 'target_branch']));
    } finally {
      check.close();
    }
  });

  it('skips redundant schema migrations when user_version is already current and runs them when outdated', () => {
    const repo = mkRepo();
    const dbPath = path.join(repo, STATE_DB_REL_PATH);
    withStateDb(repo, (db) => {
      db.upsertTaskStatus({
        slug: 'sentinel',
        phase: 'STARTED',
        baseRef: 'main',
        headSha: null,
        verifiedSha: null,
        verifyPassed: null,
        verifyAttempts: 0,
        note: 'init',
        updatedAt: '2026-12-24T00:00:00.000Z',
      });
    });

    // Inject a legacy phase value while keeping user_version at current schema version.
    const seed = new DatabaseSync(dbPath);
    try {
      expect(seed.prepare('PRAGMA user_version').get()?.['user_version']).toBe(STATE_DB_SCHEMA_VERSION);
      seed.prepare("UPDATE task_status SET phase = 'SURGEON_RUNNING' WHERE slug = 'sentinel'").run();
    } finally {
      seed.close();
    }

    // Fast path must skip the v6->v7 UPDATE migration when user_version matches.
    withStateDb(repo, (db) => {
      expect(db.getTaskStatus('sentinel')).not.toBeNull();
    });
    const checkFast = new DatabaseSync(dbPath);
    try {
      const rawPhase = (checkFast.prepare("SELECT phase FROM task_status WHERE slug = 'sentinel'").get() as { phase?: string } | undefined)?.phase;
      expect(rawPhase).toBe('SURGEON_RUNNING');
    } finally {
      checkFast.close();
    }

    // Downgrading user_version must re-run migrations on next writable open.
    const downgrade = new DatabaseSync(dbPath);
    try {
      downgrade.exec('PRAGMA user_version = 6;');
    } finally {
      downgrade.close();
    }
    withStateDb(repo, (db) => {
      expect(db.getTaskStatus('sentinel')?.phase).toBe('WORKER_RUNNING');
    });
    const verify = new DatabaseSync(dbPath);
    try {
      const rawPhaseAfter = (verify.prepare("SELECT phase FROM task_status WHERE slug = 'sentinel'").get() as { phase?: string } | undefined)?.phase;
      expect(rawPhaseAfter).toBe('WORKER_RUNNING');
      expect(verify.prepare('PRAGMA user_version').get()?.['user_version']).toBe(STATE_DB_SCHEMA_VERSION);
    } finally {
      verify.close();
    }
  });
});
