export const reportCss = `
#cockpit .rp-form{padding:12px}
#cockpit .rp-work{color:var(--b)}
#cockpit .rp-audit{color:var(--y)}
#cockpit .rp-other{color:var(--v)}
#cockpit .rp-form label{display:flex;gap:5px;align-items:center;flex-wrap:wrap}
#cockpit .rp-form input,#cockpit .rp-form select,#cockpit .rp-sort{font:inherit;max-width:100%;padding:6px;background:var(--tm-bg);color:inherit;border:1px solid var(--tm-border);border-radius:5px;color-scheme:light dark}
#cockpit .rp-layout{display:grid;grid-template-columns:172px minmax(0,1fr);gap:14px}
#cockpit .rp-nav{align-self:start;padding:8px;display:grid;gap:5px}
#cockpit .rp-nav button{text-align:left;border-color:transparent;padding:9px}
#cockpit .rp-main{min-width:0}
#cockpit .rp-kpi{display:grid;grid-template-columns:repeat(4,minmax(0,1fr))}
#cockpit .rp-kpi>div{padding:13px;border-right:1px solid var(--tm-border-soft);overflow-wrap:anywhere}
#cockpit .rp-kpi strong{display:block;font-size:20px}
#cockpit .rp-bars{display:flex;gap:3px;height:114px;margin:14px 14px 0;align-items:stretch}
#cockpit .rp-bars button{flex:1;min-width:0;border:none;border-radius:3px;padding:0;background:var(--tm-bg)}
#cockpit .rp-bars button:hover{outline:1px solid var(--g)}
#cockpit .rp-bars svg{height:100%}
#cockpit .rp-table{overflow:auto;max-height:620px}
#cockpit .rp-table table{width:100%;font-size:13px;border-collapse:collapse}
#cockpit .rp-table :is(td,th){text-align:right;padding:10px 9px;white-space:nowrap;border-bottom:1px solid var(--tm-border-soft)}
#cockpit .rp-table th{position:sticky;top:0;background:var(--tm-side);color:var(--m)}
#cockpit .rp-table :is(td,th):first-child{text-align:left;max-width:245px;white-space:normal;overflow-wrap:anywhere}
#cockpit .rp-table button{border:0;text-align:left;padding:0}
#cockpit .rp-table tr:hover{background:var(--tm-bg)}
#cockpit .rp-table td svg{height:4px;margin-top:4px}
@media(max-width:1100px){#cockpit .rp-layout{display:block}#cockpit .rp-nav{display:flex;flex-wrap:wrap}}
@media(max-width:690px){#cockpit .rp-kpi{grid-template-columns:1fr 1fr}#cockpit .rp-bars{gap:1px}}
`;

export const reportScript = String.raw`
 const hour=3600000;
 const endHour=Math.floor(Date.now()/hour)*hour;
 let rpRanges=[endHour-hour,endHour,endHour-2*hour,endHour-hour],rpTask='',rpCompare=false,rpSeq=0,rpData=null,rpSection='stage',rpSort='elapsed';
 const sections={stage:'Time by stage',task:'Work orders & chats',role:'By role',model:'By model',outcome:'Results & quality',cost:'Tokens & costs',check:'Verification & audits',wait:'Waits & data quality'};
 const stageNames={environment:'Setup & recovery',coord_inspect:'Research',scout:'Preflight',coord_turn:'Coordination',run:'Implement',run_fix:'Revise',run_review_fix:'Post-audit fixes',verify_unit:'Unit checks',verify_integration:'Integration',review_diff:'Diff audit',review_product:'Product audit',merge:'Merge',e2e:'E2E'};
 const local=t=>{const d=new Date(t);return new Date(t-d.getTimezoneOffset()*60000).toISOString().slice(0,16)};
 const stamp=t=>local(t).replace('T',' ');
 const secs=n=>n==null?'—':fmt(Math.round(n/100)/10);
 const money=v=>v==null?'—':'$'+v.toFixed(4);
 const percent=v=>v==null?'—':(v*100).toFixed(1)+'%';
 const duration=n=>Math.floor(n/hour)+'h '+Math.floor(n/60000)%60+'m '+Math.floor(n/1000)%60+'s';
 let rpTasks=[];
 const rpButton=(key,name,on=false)=>'<button data-rp="'+esc(key)+'" class="'+(on?'on':'')+'">'+esc(name)+'</button>';
 function readReport(){
   if(!reporting)return;
   const [a,b,c,d]=rpRanges;
   if(!(b>a)||rpCompare&&!(d>c)){status.textContent='End time must be after start time.';return;}
   status.textContent='Summarizing period…';rpData=null;content.querySelector('.rp-layout')?.remove();
   vscode.postMessage({type:'readReport',seq:++rpSeq,'from-ms':a,'until-ms':b,...(rpCompare?{'compare-from-ms':c,'compare-until-ms':d}:{}),task:rpTask});
 }
 function receiveReport(msg){
   if(msg.seq!==rpSeq)return;
   if(!msg.data?.reports?.length){status.textContent='Could not load data. Try a shorter period or check the CLI and records.';return;}
   rpData=msg.data;rpTasks=rpData.tasks;
   status.textContent='Period report v'+rpData.version+' · Generated '+stamp(rpData.generated)+' / End time excluded · Local time';
   drawReport();
 }
 function showReport(){
   stop();pauseDashboard();reporting=true;monitoring=false;
   healthOpen=false;$('cpHealth').classList.remove('on');
   $('cpMonitor').classList.remove('on');$('cpHome').classList.remove('on');$('cpReport').classList.add('on');
   drawReport();readReport();
 }
 $('cpReport').onclick=showReport;
 function form(){
   const dates=rpRanges.slice(0,rpCompare?4:2).map((t,i)=>'<label>'+(i%2?'to':i?'B · Comparison':'A · Primary')+' <input type="datetime-local" id="date'+i+'" value="'+local(t)+'"></label>').join('');
   return '<div class="bar box rp-form"><strong>Performance metrics</strong>'+rpButton('single','Period report',!rpCompare)+rpButton('compare','Compare two periods',rpCompare)+
    '<select id="rpTask" aria-label="Scope"><option value="">Entire repository</option>'+rpTasks.map(t=>'<option value="'+esc(t)+'" '+(t===rpTask?'selected':'')+'>'+esc(t==='repo-main'?'Unassigned chats':t)+'</option>').join('')+'</select><span class="space"></span>'+rpButton('csv','CSV ↓')+'</div>'+
    '<div class="bar box rp-form">'+rpButton('hour','Last hour')+rpButton('day','24 hours')+rpButton('week','7 days')+dates+rpButton('apply','Summarize',true)+'</div>';
 }
 const rpKey=()=>rpSection==='cost'?'model':rpSection==='check'?'stage':rpSection;
 const rowLabel=n=>rpKey()==='stage'?(stageNames[n]||n):rpKey()==='role'?({E:'Environment',O:'Control',A:'Implement',M:'Automation',Q:'Audit',R:'Research',H:'Human'}[n]||n):n==='repo-main'?'Unassigned chats':n;
 function rowsFor(r){
   return (r.groups[rpKey()]||[]).filter(g=>rpSection!=='check'||/^(verify|review|e2e)/.test(g.name));
 }
 function rowPairs(){
   const [a,b]=rpData.reports;
   const groups=[rowsFor(a),b?rowsFor(b):[]].map(list=>new Map(list.map(g=>[g.name,g])));
   return [...new Set(groups.flatMap(g=>[...g.keys()]))].map(name=>({name,a:groups[0].get(name),b:groups[1].get(name)}))
     .sort((x,y)=>(y.a?.[rpSort]??-1)-(x.a?.[rpSort]??-1)||x.name.localeCompare(y.name));
 }
 function chart(r,idx){
   const keys=['work','audit','machine','other'];
   const total=b=>keys.reduce((x,k)=>x+b[k],0);
   const peak=Math.max(0,...r.buckets.map(total)),max=Math.max(...rpData.reports.flatMap(x=>x.buckets.map(total)),1);
   return '<section class="box"><header>'+(idx?'B · Comparison':'A · Primary')+' · Total load by interval<small class="space"><span class="rp-work">■ Implementation</span> <span class="good">■ Automation</span> <span class="rp-audit">■ Audit</span> <span class="rp-other">■ Research & coordination</span></small></header><div class="rp-bars">'+r.buckets.map((b,j)=>{
     let h=0;
     return '<button data-rp="bin:'+idx+':'+j+'" title="'+stamp(b.from)+' – '+stamp(b.until)+' '+secs(total(b))+' s"><svg viewBox="0 0 10 100" preserveAspectRatio="none">'+keys.map((k,i)=>{
       const v=100*b[k]/max;h+=v;
       return '<rect x="0" y="'+(100-h)+'" height="'+v+'" width="10" fill="'+color(['b','y','g','v'][i])+'"/>';
     }).join('')+'</svg></button>';
   }).join('')+'</div><div class="entry bar muted">'+stamp(r.from)+'<span class="space">Max '+secs(peak)+' s / '+fmt((r.buckets[0].until-r.from)/60000)+' m </span><span class="space">'+stamp(r.until)+'</span></div></section>';
 }
 function kpis(){
   const [a,b]=rpData.reports;
   return '<div class="box rp-kpi">'+[['Total stage time',r=>duration(r.totals.elapsed)],['Completed · per hour',r=>r.totals.count+' · '+fmt(r.totals.perHour)],['Failed / stopped / blocked',r=>[r.totals.failed,r.totals.halted,r.totals.blocked].join(' / ')],['API equivalent USD',r=>money(r.totals.usd)]].map(([name,f])=>'<div><small>'+name+'</small><strong>'+f(a)+'</strong>'+(b?'<small>B '+f(b)+'</small>':'')+'</div>').join('')+'</div>';
 }
 function table(){
   const list=rowPairs(), comparison=rpData.reports.length===2, tokens=['cost','model'].includes(rpSection);
   const max=Math.max(1,...list.map(p=>p.a?.elapsed||0));
   const headers=['Item','Completed','Total s','Mean s','P95 s','Failures / rate','/h',...(tokens?['Input','Output','Cache']:[]),'USD',...(comparison?['B total s','Δ s','Δ pp']:[])];
   const diff=(v,w,f)=>v==null||w==null?'—':(v>w?'+':'')+f(v-w);
   return '<section class="box"><header>'+sections[rpSection]+'<select class="rp-sort space" id="rpSort" aria-label="Sort by">'+Object.entries({elapsed:'Total time',count:'Completed',failed:'Failures',p95:'P95',usd:'Cost'}).map(([k,v])=>'<option value="'+k+'" '+(k===rpSort?'selected':'')+'>'+v+'</option>').join('')+'</select></header>'+
    '<div class="rp-table"><table><thead><tr>'+headers.map(h=>'<th>'+h+'</th>').join('')+'</tr></thead><tbody>'+list.map(({a,b,name},i)=>{
      const cells=[rpButton('group:'+i,rowLabel(name)),a?.count??'—',secs(a?.elapsed)+(a?'<svg><rect height="4" width="'+100*a.elapsed/max+'%" fill="var(--b)"/></svg>':''),secs(a?.mean),secs(a?.p95),a?a.failed+' · '+percent(a.failureRate):'—',a?fmt(a.perHour):'—',
        ...(tokens?['input','output','cache'].map(k=>a?fmt(a[k]):'—'):[]),money(a?.usd),...(comparison?[secs(b?.elapsed),diff(a?.elapsed,b?.elapsed,secs),diff(a?.failureRate,b?.failureRate,n=>(100*n).toFixed(1))]:[])];
      return '<tr>'+cells.map(c=>'<td>'+c+'</td>').join('')+'</tr>';
    }).join('')+'</tbody></table></div>'+(!list.length?'<div class="entry muted">No matching records in this period</div>':'')+'</section>';
 }
 function waitRows(){
   return rpData.reports.map((r,i)=>'<section class="box"><header>'+(i?'B':'A')+' · Verification lock</header><div class="entry">Average concurrent sessions '+(r.aas==null?'—':fmt(r.aas))+' Parent stages with no confirmed end '+r.unconfirmed+' · Unknown cost '+r.totals.missingCost+' </div>'+
    (r.waitHistoryPartial?'<div class="entry bad">Events older than the retention window are missing.</div>':'')+
    (r.waits.map(w=>'<div class="entry">'+esc(w.task)+' · '+esc(w.lock)+' '+stamp(w.start)+' '+(w.elapsed==null?'Release unconfirmed':secs(w.elapsed)+' s')+'</div>').join('')||'<div class="entry muted">No waits recorded. Waits before tracking started cannot be recovered.</div>')+'</section>').join('');
 }
 function drawReport(){
   content.innerHTML=form();
   if(!rpData)return;
   content.insertAdjacentHTML('beforeend','<div class="rp-layout"><div class="box rp-nav">'+Object.entries(sections).map(([k,v])=>rpButton('section:'+k,v,rpSection===k)).join('')+'</div><div class="rp-main">'+
     '<div class="entry muted">'+esc(rpData.task||'Entire repository')+' · Completed parent stages / Time within period. Completions and costs count at end time. '+rpData.reports.map((r,i)=>(i?'B':'A')+' Unknown cost '+r.totals.missingCost+' ').join(' ')+'</div>'+
     kpis()+rpData.reports.map((r,i)=>{
       const e=r.environment;
       if(!e||!(e.ready+e.repairs+e.blocked))return '';
       return '<div class="entry">'+(i?'B':'A')+' Environment ready '+e.ready+' Automatic recovery '+e.recovered+' / '+e.repairs+' Retries '+e.retries+' Missing approval '+e.blocked+'</div>';
     }).join('')+rpData.reports.map(chart).join('')+(rpSection==='wait'?waitRows():table())+
     '<div class="entry muted">Select a row or interval for details. Mean and P95 use the full duration of completed stages. P95 requires 20 samples. Failure rate uses only passes and failures. USD estimates divide recorded JPY by '+esc(rpData.rate)+', excluding unknown costs.'+(rpData.reports.length===2?' Differences are A − B.':'')+'</div></div></div>');
 }
 function reportDetail(kind,i,j){
   const group=kind==='group'?rowPairs()[i]:null;
   const title=group?rowLabel(group.name):'Runs in selected interval';
   dialog.innerHTML='<header>'+esc(title)+'<span class="space"></span>'+button('close','Close')+'</header>'+rpData.reports.map((r,idx)=>{
     if(!group&&idx!==i)return '';
     const b=group?null:r.buckets[j];
     const records=r.records.filter(v=>group?v[rpKey()]===group.name:v.start<b.until&&v.end>b.from);
     const g=idx?group?.b:group?.a;
     return '<div class="entry"><b>'+(idx?'B':'A')+' '+stamp((b||r).from)+' – '+stamp((b||r).until)+'</b>'+
     (g?'<br>Completed '+g.count+' · Mean '+secs(g.mean)+'s · P95 '+secs(g.p95)+'s · Failures '+percent(g.failureRate)+' · '+money(g.usd):'')+'</div>'+
     (records.sort((a,b)=>b.elapsed-a.elapsed).map(v=>'<div class="entry">'+esc(v.task)+' · '+esc(v.stage)+' #'+v.attempt+' '+esc(v.outcome)+' '+secs(b?Math.min(b.until,v.end)-Math.max(v.start,b.from):v.elapsed)+' s<br><small>'+stamp(v.start)+' – '+stamp(v.end)+' · '+esc(v.model)+' · '+esc(v.id)+'</small></div>').join('')||'<div class="entry muted">None</div>');
   }).join('');
   dialog.showModal();
 }
 function exportReport(){
   if(!rpData)return;
   const heading=['Period','Start','End','Target','Generated','Schema version','Section','Item','Completed','Total s','Mean s','P95 s','Failed','Failure rate','Stopped','Blocked','/h','Input','Output','Cache','USD','Unknown cost'];
   const rows=[heading];
   for(const [i,r] of rpData.reports.entries()){
     const prefix=[i?'B':'A',new Date(r.from).toISOString(),new Date(r.until).toISOString(),rpData.task||'Overall',new Date(rpData.generated).toISOString(),rpData.version];
     for(const [section,groups] of Object.entries({total:[{...r.totals,name:'Total'}],...r.groups})){
       for(const g of groups)rows.push([...prefix,sections[section]||'Total',g.name,g.count,g.elapsed/1000,g.mean==null?null:g.mean/1000,g.p95==null?null:g.p95/1000,g.failed,g.failureRate,g.halted,g.blocked,g.perHour,g.input,g.output,g.cache,g.usd,g.missingCost]);
     }
     for(const w of r.waits)rows.push([...prefix,'Verification lock',w.task+' '+w.lock,null,w.elapsed==null?null:w.elapsed/1000]);
   }
   vscode.postMessage({type:'saveReport',rows});
 }
 content.addEventListener('change',e=>{
   if(!reporting)return;
   if(e.target.id==='rpSort'){rpSort=e.target.value;drawReport();}
   if(e.target.id==='rpTask'){rpTask=e.target.value;readReport();}
 });
 content.addEventListener('click',e=>{
   if(!reporting)return;
   const el=e.target.closest('[data-rp]');if(!el)return;
   const [key,a,b]=el.dataset.rp.split(':');
   if(key==='group'||key==='bin'){reportDetail(key,Number(a),Number(b));return;}
   if(key==='csv'){exportReport();return;}
   if(key==='section'){rpSection=a;drawReport();return;}
   if(key==='hour'||key==='day'||key==='week'){
     const end=key==='hour'?Math.floor(Date.now()/hour)*hour:Math.floor(Date.now()/60000)*60000;
     const length=hour*({hour:1,day:24,week:168})[key];
     rpRanges=[end-length,end,end-2*length,end-length];
   }else{
     const pending=rpRanges.map((t,i)=>$('date'+i)?Date.parse($('date'+i).value):t);
     if(!pending.every(Number.isFinite)||pending[1]<=pending[0]||rpCompare&&pending[3]<=pending[2]){status.textContent='Check the start and end times.';return;}
     rpRanges=pending;
     if(key==='compare'&&!rpCompare){rpRanges[3]=pending[0];rpRanges[2]=2*pending[0]-pending[1];rpCompare=true;}
     if(key==='single')rpCompare=false;
   }
   drawReport();readReport();
 });
`;
