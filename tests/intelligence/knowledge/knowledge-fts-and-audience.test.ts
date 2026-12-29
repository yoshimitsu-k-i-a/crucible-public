import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  parseKnowledgeCardMarkdown,
  resolveKnowledgeCardAudience,
  saveKnowledgeCard,
  searchKnowledgeForOrchestrator,
  syncKnowledgeFtsIndex,
} from '../../../src/intelligence/knowledge/knowledge-store.js';
import { issueOrReviseWorkOrder } from '../../../src/governance/protocol/protocol-ledger.js';

const tempDirs: string[] = [];

function makeRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crucible-fts-'));
  tempDirs.push(dir);
  fs.mkdirSync(path.join(dir, 'docs', 'ontology'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'docs', 'ontology', 'core.md'),
    [
      '# Ontology: Core',
      '- **Status:** active',
      '- **AppliesTo:** src/**',
      '## Responsibility',
      'Provide core verification logic.',
    ].join('\n'),
    'utf8',
  );
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('audience-partitioned zero-dep FTS5 RAG', () => {
  it('parses Audience metadata and defaults anchored/pitfall cards to implementation', () => {
    const oCard = parseKnowledgeCardMarkdown({
      id: 'arch-1',
      relPath: 'docs/knowledge/arch-1.md',
      markdown: '# Arch\n\n- **Kind:** architecture\n- **Status:** active\n- **Audience:** orchestrator\n- **Updated:** 2026-12-23T00:00:00.000Z\n\nDomain separation.',
    });
    expect(oCard.errors).toEqual([]);
    expect(resolveKnowledgeCardAudience(oCard.card)).toBe('orchestrator');

    const implCard = parseKnowledgeCardMarkdown({
      id: 'pitfall-foo',
      relPath: 'docs/knowledge/pitfall-foo.md',
      markdown: '# Pitfall\n\n- **Kind:** pitfall\n- **Status:** active\n- **Updated:** 2026-12-23T00:00:00.000Z\n\nDetails.',
    });
    expect(resolveKnowledgeCardAudience(implCard.card)).toBe('implementation');
  });

  it('returns only orchestrator-audience cards and work orders for Japanese and English FTS5 queries', () => {
    const repo = makeRepo();
    saveKnowledgeCard({
      repoRoot: repo,
      id: 'domain-policy',
      title: '集計ポリシー決定',
      kind: 'decision',
      audience: 'orchestrator',
      tags: ['billing', '集計'],
      body: '集計金額は返金控除後の純額を採用する。',
      force: true,
    });
    saveKnowledgeCard({
      repoRoot: repo,
      id: 'impl-secret-pitfall',
      title: '集計内部バグメモ',
      kind: 'pitfall',
      audience: 'implementation',
      tags: ['billing', '集計'],
      body: 'src/billing/internal.ts の calculateRawTotal 関数でオーバーフローする。',
      force: true,
    });
    issueOrReviseWorkOrder(repo, {
      id: 'billing-net',
      title: 'Net billing totals',
      purpose: 'Compute net billing totals for invoices.',
      acceptanceCriteria: ['Exclude refunds.'],
      domainIds: ['core'],
    });

    const sync = syncKnowledgeFtsIndex(repo);
    expect(sync.indexedCount).toBe(3);
    expect(sync.orchestratorCount).toBe(2);
    expect(sync.implementationCount).toBe(1);

    const jpRes = searchKnowledgeForOrchestrator(repo, { text: '集計金額' });
    expect(jpRes.hits.map((h) => h.docId)).toContain('domain-policy');
    expect(jpRes.hits.map((h) => h.docId)).not.toContain('impl-secret-pitfall');

    const enRes = searchKnowledgeForOrchestrator(repo, { text: 'billing refunds' });
    expect(enRes.hits.map((h) => h.docId)).toContain('wo:billing-net');
    expect(enRes.hits.map((h) => h.docId)).not.toContain('impl-secret-pitfall');
    expect(JSON.stringify(enRes.hits)).not.toContain('calculateRawTotal');
  });
});
