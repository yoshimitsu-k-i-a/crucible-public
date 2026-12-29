export const healthCss = `
#cockpit .ph-tools{margin-top:12px}
#cockpit .ph-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));column-gap:12px}
#cockpit .ph-grid .box{padding:14px 16px;overflow-wrap:anywhere}
#cockpit .ph-grid h3{font-size:14px;margin:0 0 6px}
#cockpit .ph-value{font-size:25px;font-weight:600;line-height:1.3}
#cockpit .ph-grid svg{height:5px;margin:12px 0;background:var(--tm-bg);border-radius:3px;overflow:hidden}
#cockpit .ph-measure{display:flex;gap:8px;align-items:baseline;flex-wrap:wrap;margin-top:6px}
#cockpit .ph-measure b{font-size:18px}
#cockpit .ph-rows{max-height:420px;overflow:auto}
#cockpit .ph-item{display:grid;grid-template-columns:minmax(0,1fr) auto auto;align-items:center;gap:12px}
#cockpit .ph-item button{padding:4px 10px}
#cockpit .ph-item small{display:block}
#cockpit .ph-primary{background:var(--vscode-button-background,#0e639c);color:var(--vscode-button-foreground,#fff);border-color:transparent}
#cockpit .ph-primary:hover{background:var(--vscode-button-hoverBackground,#1177bb)}
#cockpit .ph-form{padding:16px;display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px}
#cockpit .ph-form label{display:flex;flex-direction:column;gap:4px}
#cockpit .ph-span{grid-column:1/-1}
#cockpit .ph-form input,#cockpit .ph-form select{font:inherit;width:100%;min-width:0;padding:6px;background:var(--tm-bg);color:inherit;border:1px solid var(--tm-border);border-radius:5px}
#cockpit .ph-form input:read-only{color:var(--m)}
#cockpit .ph-form fieldset{border:0;margin:0;padding:0;min-width:0;display:contents}
#cockpit .ph-form button:disabled{cursor:wait;opacity:.6}
@media(max-width:900px){#cockpit .ph-grid{grid-template-columns:repeat(2,minmax(0,1fr))}}
@media(max-width:600px){#cockpit .ph-grid,#cockpit .ph-form{grid-template-columns:minmax(0,1fr)}#cockpit .ph-item{grid-template-columns:minmax(0,1fr) auto;gap:4px}#cockpit .ph-item>div:first-child{grid-column:1/-1}}
`;

export const healthScript = String.raw`
 let phDays=30,phSeq=0,phData=null,phSaving=false,phList='trials';
 const phChoice={accepted:'Accepted',rejected:'Rejected',pending:'On hold'};
 const phAI=value=>value===true?'AI passed':value===false?'AI requested fixes':'AI verdict unknown';
 function phDuration(ms){
   if(ms==null)return '—';
   const minutes=Math.floor(ms/60000);
   if(!minutes)return Math.floor(ms/1000)+'s';
   if(minutes<60)return minutes+'m ';
   if(minutes<1440)return Math.floor(minutes/60)+'Time '+minutes%60+'m ';
   return Math.floor(minutes/1440)+'d '+Math.floor(minutes/60)%24+'Time';
 }
 function phRate(title,number,base,description,tint){
   const a=phData.current,b=phData.previous,n=a[number],d=a[base],old=b[base];
   const rate=d?100*n/d:0;
   const prior=old?(100*b[number]/old).toFixed(1)+'% ('+b[number]+' / '+old+')':'—';
   return '<section class="box"><h3>'+title+'</h3><div class="bar"><span class="ph-value">'+(d?rate.toFixed(1)+'%':'—')+'</span><small>'+(d?fmt(n)+' / '+fmt(d)+' ':'No matching records')+'</small></div>'+
     '<svg aria-hidden="true"><rect height="5" width="'+rate+'%" fill="var(--'+tint+')"/></svg>'+
     '<div>'+description+'</div><small>Previous '+phDays+' days '+prior+'</small></section>';
 }
 function phMeasure(label,value,info){
   return '<div class="ph-measure"><span>'+label+'</span><b class="space">'+value+'</b></div><small>'+info+'</small>';
 }
 function phRepeat(label,key){
   const n=phData.current[key],p=phData.previous[key];
   return phMeasure(label,n.total==null?'—':fmt(n.total)+'','Records '+n.count+' · Previous '+phDays+' days '+(p.total==null?'—':fmt(p.total)+' / '+p.count+''));
 }
 function phRows(){
   const trials=phList==='trials',rows=trials?phData.candidates:phData.assessments;
   const total=trials?phData.total:phData.current.count;
   const buttons=[['trials','AI review candidates',phData.total],['history','Human evaluations',phData.current.count]].map(([key,label,count])=>
     '<button data-ph-list="'+key+'" class="'+(phList===key?'on':'')+'">'+label+' '+count+'</button>').join('');
   return '<header>'+buttons+'<small class="space">'+(trials?'Latest review per task · Recently updated first':'By evaluation date')+(total>rows.length?' Latest '+rows.length+' shown':'')+'</small></header><div class="ph-rows">'+
    (rows.map((row,i)=>{
      const saved=trials?row.assessment:row;
      const details=saved&&!trials?[
        saved.repeatFeedback==null?'':'Repeated feedback '+saved.repeatFeedback+'', saved.repeatApproach==null?'':'Retries '+saved.repeatApproach+'',
        saved.handoff==null?'':'Handoff '+(saved.handoff==='matched'?'Matched':'Diverged'),saved.minutes==null?'':'Decision '+saved.minutes+'m '
      ].filter(Boolean).join(' · '):'';
      return '<div class="entry ph-item"><div><strong>'+esc(row.workOrderId)+'</strong><small>'+
        (row.candidateSha?esc(row.candidateSha.slice(0,10)):'No SHA')+' '+stamp(Date.parse(trials?row.reviewedAt:row.decidedAt))+' '+phAI(row.aiApproved)+'</small>'+
        (details?'<small>'+details+'</small>':'')+'</div><span>'+(saved?phChoice[saved.decision]:'Unrated')+'</span>'+
        '<button data-edit="'+i+'">'+(saved?'Edit':'Evaluate')+'</button></div>';
    }).join('')||'<div class="entry muted">'+(trials?'No review candidates in this period. Use Record evaluation to select a task.':'No human evaluations in this period.')+'</div>')+'</div>';
 }
 function drawHealth(){
   const d=phData,a=d.current,x=d.interventions,t=d.delivery;
   content.innerHTML='<div class="bar ph-tools"><strong>Project health</strong>'+
     [7,30,90].map(n=>'<button data-days="'+n+'" aria-pressed="'+(n===phDays)+'" class="'+(n===phDays?'on':'')+'">'+n+'d</button>').join('')+
     '<button class="space ph-primary" id="phAdd">+ Record evaluation</button></div>'+
     '<div class="box entry bar">AI reviews '+fmt(d.total)+' (passed '+fmt(d.approved)+') · Human evaluations '+fmt(a.count)+' (decided '+fmt(a.decided)+')'+
     '<small class="space">'+(a.count?'Unrecorded values are excluded.':'Record decisions on the candidates below to see metrics.')+'</small></div>'+
     '<div class="ph-grid">'+
     phRate('Human acceptance rate','accepted','decided','Accepted candidates / candidates with a final decision','g')+
     phRate('Human rejection after AI approval','aiRejectedByHuman','aiApproved','Human rejections / AI-approved candidates with a final decision','y')+
     phRate('Intent preserved after handoff','matched','handoffs','Faithful handoffs / evaluated handoffs','b')+
     '<section class="box"><h3>Time and cost to first acceptance</h3>'+
     phMeasure('Median elapsed time',phDuration(t.medianMs),'From first run to recorded acceptance '+t.timed+' / '+d.firstAccepted+'')+
     phMeasure('Total API equivalent',money(t.usd),'Cost data available '+t.priced+' / '+d.firstAccepted+' · Partial data '+t.partial+'')+'</section>'+
     '<section class="box"><h3>Human intervention and decision time</h3>'+
     phMeasure('Decision requests answered',fmt(x.count)+'','Pending replies · All time '+fmt(x.pending)+' · Median response time '+phDuration(x.medianWaitMs))+
     phMeasure('Decision time',a.minutes.total==null?'—':fmt(a.minutes.total)+'m ','Total time entered during evaluation '+a.minutes.count+'')+'</section>'+
     '<section class="box"><h3>Repeated feedback and attempts</h3>'+phRepeat('Repeated findings','repeatFeedback')+phRepeat('Retries of rejected approaches','repeatApproach')+'</section></div>'+
     '<section id="phRows" class="box">'+phRows()+'</section>'+
     '<details class="box"><summary>Method and data coverage</summary><div class="entry">Last '+phDays+' days. AI reviews use the latest review with a known candidate commit, grouped by update date. Human evaluations are recorded per task and commit. Acceptance rates exclude pending decisions. Rejection after AI approval only includes candidates with confirmed approval for the same commit at decision time.</div>'+
     '<div class="entry">Acceptance time is when you record acceptance here. For each first acceptance, elapsed time includes waiting and costs include parent stages completed before acceptance. USD estimates convert recorded costs at the current configured rate. Response time runs from the request to the first reply.</div>'+
     '<div class="entry">Enter repeated feedback, retries under the same conditions, handoff results and decision time manually. Blank means unrecorded, and zero means confirmed zero. Evaluations stay in the local project database and do not change merge or task status.</div></details>';
 }
 function readHealth(){
   if(!healthOpen||phSaving)return;
   status.textContent='Summarizing project history…';
   content.innerHTML='';
   vscode.postMessage({type:'readHealth',seq:++phSeq,days:phDays});
 }
 function receiveHealth(msg){
   if(msg.seq!==phSeq)return;
   const saved=msg.type==='healthSaved';
   if(saved!==phSaving)return;
   phSaving=false;
   const d=msg.data;
   if(d?.days!==phDays||!d?.current||!Array.isArray(d?.candidates)||!Array.isArray(d?.assessments)){
     if(saved){
       $('phFields').disabled=false;
       $('phError').textContent='Could not confirm the save. Check your entries. If the record changed elsewhere, refresh before editing.';
     }else status.textContent='Could not load project health. Check the CLI version and project history.';
     return;
   }
   if(saved){dialog.close();phList='history';}
   phData=d;
   status.textContent=(saved?'Evaluation saved ':'')+stamp(d.from)+' to '+stamp(d.generated)+' · Entire project · Manual refresh';
   drawHealth();
 }
 function editHealth(row){
   const saved=row?.assessment??(row?.revision?row:null);
   const input=(id,label,value)=>'<label>'+label+'<input id="'+id+'" type="number" min="0" max="999999" step="1" placeholder="Unrecorded" value="'+esc(value??'')+'"></label>';
   dialog.innerHTML='<header id="phTitle">'+(saved?'Edit evaluation':'Record product evaluation')+'</header>'+
     '<form class="ph-form" id="phForm"><fieldset id="phFields">'+
     '<label class="ph-span">Task ID<input required maxlength="200" id="phTask" placeholder="e.g. improve-search" value="'+esc(row?.workOrderId||'')+'" '+(row?'readonly':'')+'></label>'+
     '<label class="ph-span">Candidate commit SHA (optional)<input id="phSha" maxlength="64" placeholder="One record per task if omitted" value="'+esc(row?.candidateSha||'')+'" '+(row?'readonly':'')+'></label>'+
     '<label>Human decision<select required id="phDecision"><option value="">Select an option</option><option value="accepted">Accepted</option><option value="rejected">Rejected</option><option value="pending">On hold</option></select></label>'+
     '<label>Handoff to another AI or session<select id="phHandoff"><option value="">Unrated or not applicable</option><option value="matched">Intent preserved</option><option value="missed">Intent changed</option></select></label>'+
     input('phFeedback','Times the same feedback was repeated',saved?.repeatFeedback)+input('phApproach','Retries of a rejected approach under the same conditions',saved?.repeatApproach)+
     input('phMinutes','Your decision time (minutes)',saved?.minutes)+
     '<small>Enter totals for this candidate. Leave unknown values blank. Use whole minutes.</small>'+
     '<small class="ph-span">'+(!row?'Records without a SHA are counted separately from reviewed candidates for the same task. Choose reviewed candidates from the list.<br>':'')+'This record does not affect merges or review results.'+(saved?'Editing updates the existing evaluation.':'Edit existing task and SHA pairs in the history.')+'</small>'+
     '<div id="phError" class="ph-span bad" role="alert"></div><div class="bar ph-span"><button type="button" id="phClose" class="space">Cancel</button><button class="ph-primary" type="submit" id="phSave">Save</button></div></fieldset></form>';
   $('phDecision').value=saved?.decision||'';
   $('phHandoff').value=saved?.handoff||'';
   $('phClose').onclick=()=>dialog.close();
   $('phForm').onsubmit=e=>{
     e.preventDefault();
     if(phSaving)return;
     const workOrderId=$('phTask').value.trim(),candidateSha=$('phSha').value.trim().toLowerCase();
     if(!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(workOrderId)||candidateSha&&!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(candidateSha)){
       $('phError').textContent='Use lowercase ASCII letters and digits separated by hyphens for task IDs, and 40 or 64 hexadecimal digits for the SHA.';return;
     }
     if(!saved&&phData.assessments.some(a=>a.workOrderId===workOrderId&&a.candidateSha===candidateSha)){
       $('phError').textContent='Already recorded. Edit the record under Human evaluations.';return;
     }
     const count=id=>$(id).value===''?null:$(id).valueAsNumber;
     const assessment={project:phData.project,workOrderId,candidateSha,revision:saved?.revision??0,
       decision:$('phDecision').value,handoff:$('phHandoff').value||null,minutes:count('phMinutes'),
       repeatFeedback:count('phFeedback'),repeatApproach:count('phApproach')};
     phSaving=true;$('phFields').disabled=true;$('phError').textContent='Saving…';
     vscode.postMessage({type:'saveHealth',days:phDays,seq:++phSeq,assessment});
   };
   dialog.setAttribute('aria-labelledby','phTitle');
   dialog.addEventListener('close',()=>dialog.removeAttribute('aria-labelledby'),{once:true});
   dialog.showModal();
   (row?$('phDecision'):$('phTask')).focus();
 }
 dialog.addEventListener('cancel',e=>{if(phSaving)e.preventDefault();});
 $('cpHealth').onclick=()=>{
   stop();pauseDashboard();healthOpen=true;monitoring=false;reporting=false;
   for(const id of ['cpHealth','cpReport','cpMonitor','cpHome'])$(id).classList.toggle('on',id==='cpHealth');
   readHealth();
 };
 content.addEventListener('click',e=>{
   if(!healthOpen||phSaving)return;
   const el=e.target.closest('button');
   if(!el)return;
   if(el.id==='phAdd')editHealth(null);
   else if(el.dataset.days){phDays=Number(el.dataset.days);readHealth();}
   else if(el.dataset.phList){phList=el.dataset.phList;$('phRows').innerHTML=phRows();}
   else if(el.dataset.edit!=null)editHealth((phList==='trials'?phData.candidates:phData.assessments)[Number(el.dataset.edit)]);
 });
`;
