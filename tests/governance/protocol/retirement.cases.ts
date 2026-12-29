import { afterEach, beforeEach, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { cancelOrchestratorItem } from '../../../src/orchestration/queue/orchestrator.js';
import { withStateDb } from '../../../src/infrastructure/database/state-db.js';
import { cancelWorkOrder, findOpenBlockingAlertsInTx, issueOrReviseWorkOrder,
  recordProductQualityAlert, requestHumanDecision } from '../../../src/governance/protocol/protocol-ledger.js';

export function retiredOrders() {
  let root: string;
  function issue(id: string, file = id, dependsOn: string[] = [], publicContracts: string[] = []) {
    return issueOrReviseWorkOrder(root, { id, title: 'Improve ' + id, purpose: 'Keep geometry stable for ' + id,
      acceptanceCriteria: ['Preserve the original scale'], domainIds: ['engine'], targetFiles: ['src/' + file + '.ts'],
      dependsOn, publicContracts });
  }
  const alert = (affectedWorkOrders: string[] = []) => recordProductQualityAlert(root, {
    workOrderId: 'fish', category: 'non-convergence', productImpactSummary: 'Repeated failures',
    contractGap: 'Placement', affectedWorkOrders,
  });
  const request = (affectedWorkOrders: string[] = []) => requestHumanDecision(root, {
    workOrderId: 'fish', reason: 'needs_review', summary: 'Confirm placement', options: ['Confirm'], affectedWorkOrders,
  });
  const status = (id: string) => withStateDb(root, db => db.getProtocolMessage(id)?.status);
  const blocked = (id: string) => withStateDb(root, db =>
    findOpenBlockingAlertsInTx(db, db.getWorkOrder(id)!).map(m => m.id));
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'retired-'));
    mkdirSync(join(root, 'docs/ontology'), {recursive:true});
    writeFileSync(join(root,'docs/ontology/engine.md'),
      '# Ontology: Engine\n- **Status:** active\n- **AppliesTo:** src/**\n## Responsibility\nRender all content.\n');
    issue('fish', 'fish', [], ['pose']);
    issue('plants');
  });
  afterEach(() => rmSync(root, {recursive:true, force:true}));

  it.each(['queue','order'])('supersedes only retired records atomically via %s, including late delivery', lane => {
    const a = alert(), r = request();
    const other = requestHumanDecision(root, {workOrderId:'plants', reason:'confirm', summary:'Check tree', options:[]});
    if (lane === 'queue') cancelOrchestratorItem(root,'fish','retire');
    else cancelWorkOrder(root,'fish','retire');
    expect([status(a.id),status(r.id)]).toEqual(['SUPERSEDED','SUPERSEDED']);
    expect(status(other.id)).toBe('OPEN');
    expect(alert().status).toBe('SUPERSEDED');
    expect(request().status).toBe('SUPERSEDED');
    issue('fish');
    expect(blocked('fish')).toEqual([]);
  });
  it('keeps a shared alert and decision open until the last owner retires', () => {
    const a=alert(['plants']), r=request(['plants']);
    cancelWorkOrder(root,'fish','retire');
    expect(blocked('plants')).toEqual([a.id]);
    expect(status(r.id)).toBe('OPEN');
    cancelOrchestratorItem(root,'plants');
    expect([status(a.id),status(r.id)]).toEqual(['SUPERSEDED','SUPERSEDED']);
  });
  it('uses actual files, dependencies and shared contracts rather than the whole engine domain', () => {
    issue('same','fish');
    issue('linked','linked',['fish']);
    issue('downstream','downstream',['linked']);
    issue('shared','shared',[],['pose']);
    const a=alert();
    expect(blocked('plants')).toEqual([]);
    for (const slug of ['fish','same','linked','downstream','shared']) expect(blocked(slug)).toEqual([a.id]);
  });
  it('retains explicit batch and unknown shared ownership', () => {
    const batch=recordProductQualityAlert(root,{workOrderId:'fish',category:'contract-gap',integrationBatchId:'batch',
      productImpactSummary:'Batch failed',contractGap:'Check all members'});
    const shared=request(['workspace']);
    cancelWorkOrder(root,'fish','retire');
    expect(status(batch.id)).toBe('OPEN');
    expect(status(shared.id)).toBe('OPEN');
    expect(blocked('plants')).toContain(batch.id);
  });
}
