import { expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { withStateDb, type WorkOrderRecord } from '../../src/infrastructure/database/state-db.js';
import { runCli } from '../../src/cli.js';
import { findOpenBlockingAlertsInTx } from '../../src/governance/protocol/protocol-ledger.js';

export function retirementPreview() {
  it('previews a legacy cancelled hold and applies only matching IDs without altering the active task', async () => {
    const root=mkdtempSync(join(tmpdir(),'legacy-hold-'));
    try {
      const now=new Date().toISOString();
      const owner: WorkOrderRecord={id:'old',status:'CANCELLED',revision:1,baselineHash:'base',title:'Geometry',
        purpose:'Update shape',acceptanceCriteria:[],domainIds:['engine'],publicContracts:[],dependsOn:[],nonGoals:[],
        physicalScopeGlobs:['src/**'],complexity:'standard',attachmentIds:[],sessionId:null,rulingRef:null,createdAt:now,updatedAt:now};
      const target: WorkOrderRecord={...owner,id:'current',status:'ACTIVE'};
      withStateDb(root,db=>{
        db.upsertWorkOrder(owner);
        db.upsertWorkOrder(target);
        for(const id of ['old','current']) db.upsertProtocolMessage({id:'alert_'+id,kind:'product_quality_alert',workOrderId:id,
          revision:1,baselineHash:'base',headSha:null,status:'OPEN',createdAt:now,updatedAt:now,
          payloadJson:JSON.stringify({affectedWorkOrders:[id],affectedDomains:['engine']})});
        expect(findOpenBlockingAlertsInTx(db,target).map(a=>a.id)).toEqual(['alert_current']);
      });
      const run=async (...args:string[])=>{
        let output='';
        const code=await runCli(['reconcile','retired','--repo',root,...args],{writeOut:s=>{output+=s;},writeErr:()=>{}});
        return {code,output};
      };
      const preview=await run('--json');
      expect(JSON.parse(preview.output)).toMatchObject({applied:false,messages:[{id:'alert_old'}]});
      for(const args of [['--apply'],['--apply','--ids','alert_old,alert_current'],['--apply','--ids','alert_old','--force']])
        await expect(run(...args)).rejects.toThrow(/Usage|no longer eligible/);
      expect(withStateDb(root,db=>db.getProtocolMessage('alert_old')?.status)).toBe('OPEN');
      expect((await run('--apply','--ids','alert_old')).code).toBe(0);
      withStateDb(root,db=>{
        expect(db.getProtocolMessage('alert_old')?.status).toBe('SUPERSEDED');
        expect(db.getProtocolMessage('alert_current')?.status).toBe('OPEN');
        expect(db.getWorkOrder('current')?.status).toBe('ACTIVE');
      });
      expect(JSON.parse((await run()).output).messages).toEqual([]);
    } finally {rmSync(root,{recursive:true,force:true});}
  });
}
