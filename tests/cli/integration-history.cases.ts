import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { inspectIntegrationHistory, repairIntegrationHistory } from '../../src/cli/integration-history.js';
import { loadConfig } from '../../src/config.js';
import { writeTrialRecord } from '../../src/execution/worktree/worktree.js';
import { cancelWorkOrder, issueOrReviseWorkOrder, recordQualityVerdict, requestHumanDecision } from '../../src/governance/protocol/protocol-ledger.js';
import { withStateDb } from '../../src/infrastructure/database/state-db.js';

export function integrationHistory() {
  const roots: string[] = [];
  const slug = 'routing';
  afterEach(() => {
    for (const root of roots.splice(0)) fs.rmSync(root, {recursive:true, force:true});
  });

  function repo() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(),'history-ledger-'));
    roots.push(root);
    const git = (...args: string[]) => execFileSync('git', ['-c','user.name=Test','-c','user.email=test@example.org',
      '-c','commit.gpgsign=false', ...args], {cwd:root, encoding:'utf8', windowsHide:true}).trim();
    git('init','-q','-b','main');
    git('commit','--allow-empty','-qm','Base');
    return {root,git};
  }

  function fixture() {
    const {root, git} = repo();
    const base = git('rev-parse','HEAD');
    git('checkout','-qb','crucible/routing');
    fs.mkdirSync(path.join(root,'src'));
    fs.writeFileSync(path.join(root,'src','routing.ts'),'export const routing = 1;');
    git('add','src');
    git('commit','-qm','Routing');
    const head = git('rev-parse','HEAD');
    git('checkout','-q','main');
    fs.mkdirSync(path.join(root,'docs','ontology'),{recursive:true});
    fs.writeFileSync(path.join(root,'docs','ontology','engine.md'),
      '# Ontology: Engine\n- **Status:** active\n- **AppliesTo:** src/**\n## Responsibility\nRoute water.\n');
    const {workOrder} = issueOrReviseWorkOrder(root, {
      id:slug, title:'Route water', purpose:'Keep flow balanced', domainIds:['engine'],
      acceptanceCriteria:['Preserve water volume'], targetFiles:['src/routing.ts'],mergeApproval:'auto',
    });
    const now = new Date().toISOString();
    writeTrialRecord(root, {
      schemaVersion:'crucible-task-review-v1', slug, specPath:'specs/routing.md', baseRef:'main', baseCommitSha:base,
      candidateCommitSha:head, mergedCommitSha:null, mode:'audit', deterministicPassed:true, overallRecommendation:'APPROVE',
      canMerge:true, postMergeRegression:false, pendingEvaluators:[], createdAt:now,updatedAt:now,
      evaluatorResults:loadConfig(root).evaluators.map(e=>({
        ...e, evaluatorId:e.id, status:'COMPLETED', durationMs:2, observedModel:e.model, quotaReason:null, errorMessage:null,
        audit:{recommendation:'APPROVE',conceptualIntegrityScore:9,summary:'OK',discardRationale:null,findings:[]},blackbox:null,
      })),
    });
    recordQualityVerdict(root,{workOrderId:slug,revision:workOrder.revision,baselineHash:workOrder.baselineHash,
      headSha:head,changedFiles:['src/routing.ts'],summary:'Reviewed'});
    return {root,git,base,head};
  }

  it('does not initialize SQLite to diagnose a new repository',()=>{
    const {root}=repo();
    expect(inspectIntegrationHistory(root).discrepancies).toEqual([]);
    expect(fs.existsSync(path.join(root,'.crucible-runtime'))).toBe(false);
  });

  it('records the actual mainline merge, keeps subsequent unrelated changes and does not touch Git',()=>{
    const {root,git,head}=fixture();
    expect(inspectIntegrationHistory(root).discrepancies).toEqual([]);
    git('merge','--no-ff','-qm','Manual integration',head);
    const landed = git('rev-parse','HEAD');
    git('commit','--allow-empty','-qm','Later');
    const mainHead = git('rev-parse','HEAD');
    const refs = git('show-ref');
    expect(inspectIntegrationHistory(root)).toEqual({mainHead,discrepancies:[
      {slug,candidateHead:head,ledgerStatus:'APPROVED',reason:'integrated-candidate'},
    ]});
    expect(repairIntegrationHistory(root,slug,head).mergedCommitSha).toBe(landed);
    expect(git('show-ref')).toBe(refs);
    expect(inspectIntegrationHistory(root).discrepancies).toEqual([]);
    expect(()=>repairIntegrationHistory(root,slug,head)).toThrow();
    withStateDb(root,db=>{
      expect(db.getWorkOrder(slug)?.status).toBe('MERGED');
      expect(db.getOrchestratorItemBySlug(slug)?.stage).toBe('MERGED');
      expect(db.getTrialRecord(slug)?.trial.mergedCommitSha).toBe(landed);
      expect(db.listProtocolMessages({kind:'integration_outcome'})).toHaveLength(1);
    });
  });

  it.each(['ACTIVE','APPROVED'] as const)('repairs a stalled %s only for an exact accepted mainline merge', status => {
    const {root,git,head}=fixture();
    const message = ['crucible: accept routing', '', 'Crucible-Slug: routing', 'Crucible-Outcome: accepted',
      'Crucible-Candidate-Sha: '+head, 'Crucible-Merged-Head: '+head].join('\n');
    git('merge','--no-ff','-qm',message,head);
    const landed=git('rev-parse','HEAD');
    fs.appendFileSync(path.join(root,'src/routing.ts'),'\n// Later work');
    git('commit','-qam','Later changes to the same files');
    const blockedReason = status === 'ACTIVE'
      ? 'Integration gate blocked: QualityVerdict headSha ('+head.slice(0,7)+') does not match candidateSha ().'
      : 'WorkOrder "routing" is not active (APPROVED).';
    const trial = withStateDb(root,db=>{
      db.upsertWorkOrder({...db.getWorkOrder(slug)!, status});
      db.upsertOrchestratorItem({...db.getOrchestratorItemBySlug(slug)!,stage:'BLOCKED',blockedReason});
      return db.getTrialRecord(slug)!.trial;
    });
    expect(()=>repairIntegrationHistory(root,slug,head)).toThrow(/historical/);
    writeTrialRecord(root,{...trial,mergedCommitSha:landed});
    expect(repairIntegrationHistory(root,slug,head).mergedCommitSha).toBe(landed);
    withStateDb(root,db=>{
      expect(db.getOrchestratorItemBySlug(slug)).toMatchObject({stage:'MERGED',blockedReason:null});
      expect(db.getWorkOrder(slug)?.status).toBe('MERGED');
    });
  });

  it.each(['retired','squash','requested','running','changed','reverted','stale','other checkout','moved branch'] as const)(
    'leaves the ledger untouched on %s',mode=>{
      const {root,git,head,base}=fixture();
      if(mode==='squash'){
        git('merge','--squash',head);
        git('commit','-qm','crucible: accept routing');
        expect(inspectIntegrationHistory(root).discrepancies).toEqual([]);
      } else git('merge','--ff-only',head);
      if(mode==='retired'){
        cancelWorkOrder(root,slug,'Retired');
        expect(inspectIntegrationHistory(root).discrepancies[0]?.reason).toBe('retired-candidate');
      }
      if(mode==='requested') requestHumanDecision(root,{workOrderId:slug,reason:'scope',summary:'Confirm',options:['Review']});
      if(mode==='running') withStateDb(root,db=>{
        const item=db.getOrchestratorItemBySlug(slug)!;
        db.upsertOrchestratorItem({...item,activeSessionId:'running'});
      });
      if(mode==='changed') withStateDb(root,db=>{
        const wo=db.getWorkOrder(slug)!;
        db.upsertWorkOrder({...wo,revision:wo.revision+1});
      });
      if(mode==='reverted') git('revert','--no-edit',head);
      if(mode==='moved branch') git('branch','-f','crucible/routing',base);
      if(mode==='other checkout') git('checkout','-q','crucible/routing');
      expect(()=>repairIntegrationHistory(root,slug,mode==='stale'?base:head)).toThrow();
      withStateDb(root,db=>{
        expect(db.getWorkOrder(slug)?.status).not.toBe('MERGED');
        expect(db.getTrialRecord(slug)?.trial.mergedCommitSha).toBeNull();
        expect(db.listProtocolMessages({kind:'integration_outcome'})).toEqual([]);
      });
    });
}
