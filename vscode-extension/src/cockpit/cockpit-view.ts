import { taskProgressScript } from './task-progress-view.js';
import { controlLoopCss, controlLoopScript } from './control-loop-view.js';
import { monitorScript, monitorCss } from '../monitor/monitor-view.js';
import { healthScript, healthCss } from './project-health-view.js';
import { reportScript, reportCss } from './report-view.js';

export const cockpitCss = `
${monitorCss}
${reportCss}
${healthCss}
#cockpit{--b:var(--tm-link);--g:var(--tm-green);--r:var(--tm-err);--y:var(--tm-warn);--v:var(--tm-purple);--m:var(--tm-muted);--p:var(--tm-card);max-width:1720px;margin:auto;padding:16px;line-height:1.6;font-variant-numeric:tabular-nums}
#cockpit .bar,#cockpit header,#cockpit .legend{display:flex;align-items:center;gap:9px;flex-wrap:wrap}
#cockpit header{padding:11px 14px;border-bottom:1px solid var(--tm-border);font-size:15px;font-weight:600}
#cockpit .space{margin-left:auto}
#cockpit .muted,#cockpit small{color:var(--m);font-size:12px;font-weight:400}
#cockpit button,#showCockpit{font:inherit;cursor:pointer;color:var(--tm-link);background:transparent;border:1px solid var(--tm-border);border-radius:6px;padding:4px 9px;overflow-wrap:anywhere}
#cockpit button:hover,#cockpit button.on,#showCockpit:hover{color:var(--tm-green);background:color-mix(in srgb,var(--tm-green) 11%,transparent);border-color:currentColor}
#cockpit .box{background:var(--p);border:1px solid var(--tm-border);border-radius:11px;overflow:hidden;min-width:0;margin-top:12px}
#cockpit .grid{display:grid;grid-template-columns:minmax(0,2.25fr) minmax(285px,1fr);gap:14px}
#cockpit .sparks{display:grid;grid-template-columns:repeat(4,minmax(0,1fr))}
#cockpit .sparks>div{padding:10px 15px;border-right:1px solid var(--tm-border)}
#cockpit svg{display:block;width:100%;overflow:visible}
${controlLoopCss}
#cockpit svg [role=button],#cockpit summary{cursor:pointer}
#cockpit svg [role=button]:hover{filter:brightness(1.25)}
#cockpit .entry{padding:10px 14px;overflow-wrap:anywhere;border-bottom:1px solid var(--tm-border-soft)}
#cockpit .entry button{font-size:12px;padding:1px 6px}
#cockpit .scroll,#cockpit .cp-worker-list{max-height:385px;overflow:auto}
#cockpit .lane{display:grid;grid-template-columns:clamp(130px,24%,250px) 1fr;align-items:center;gap:10px;overflow-wrap:anywhere;padding:5px 0}
#cockpit .lane svg{height:18px;background:var(--tm-bg)}
#cockpit .lane summary{display:block}
#cockpit details>summary{padding:12px;font-weight:600;color:var(--b)}
#cockpit .cp-parent{border-bottom:1px solid var(--tm-border-soft)}
#cockpit .cp-parent>summary{display:flex;gap:8px;align-items:center;padding:10px 14px;color:var(--tm-fg);overflow-wrap:anywhere}
#cockpit .cp-parent>summary::before{content:'';border:5px solid transparent;border-left-color:var(--b);transform-origin:25% 50%;flex:none}
#cockpit .cp-parent[open]>summary::before{transform:rotate(90deg)}
#cockpit .cp-parent>summary:hover{background:var(--vscode-list-hoverBackground)}
#cockpit .cp-parent>summary .space{flex:none;border-radius:10px;background:var(--tm-bg);padding:0 8px}
#cockpit .cp-children{margin:0 14px 12px 16px;padding-left:12px;border-left:2px solid var(--tm-border)}
#cockpit .cp-children .entry{padding:0;border:0;gap:4px 8px;font-size:13px}
#cockpit .cp-children .entry+.entry{margin-top:10px}
#cockpit .cp-children button{max-width:100%;text-align:left}
#cockpit .bad{color:var(--r)}
#cockpit .good{color:var(--g)}
#cockpit dialog{background:var(--tm-bg);color:var(--tm-fg);width:min(700px,94vw);max-height:80vh;border:1px solid var(--tm-border);border-radius:12px;padding:0}
#cockpit dialog::backdrop{background:#050b16aa}
#cockpit dialog header{position:sticky;top:0;background:var(--p)}
@media(max-width:1080px){#cockpit .grid{display:block}}
@media(max-width:680px){#cockpit{padding:6px}#cockpit .sparks{grid-template-columns:repeat(2,minmax(0,1fr))}}
`;

export const cockpitMarkup = `
<section id="cockpit">
<div class="bar"><strong>Crucible</strong><button id="cpHome" class="on">◈ Dashboard</button><button id="cpMonitor">⌁ Activity monitor</button>
<button id="cpReport">▥ Period report</button><button id="cpHealth">◇ Project health</button><button class="space" id="cpRefresh">↻ Refresh</button><button id="cpLegacy">Per-chat workflow and controls →</button></div>
<div id="cpStatus" class="muted" role="status">Loading run history…</div>
<div id="cpContent"></div><dialog id="cpDialog"></dialog></section>`;

export const cockpitScript = String.raw`
function mountCockpit(){
 const root=$('cockpit'), content=$('cpContent'), dialog=$('cpDialog'), status=$('cpStatus');
 if (!root || !document.querySelector) return;
 let nameIds=[], data, filter='', timeline='', timer, playing=false, lastObservation;
 const refreshMs=15000;
 const names={E:'Environment',PdM:'PdM',O:'Control',R:'Research',A:'Implement',M:'Unit checks',Q:'Diff audit',T:'Integration',product:'Product audit',merge:'Merge',H:'Human'};
 const colors={E:'g',PdM:'v',O:'b',R:'v',A:'b',M:'g',Q:'y',T:'g',product:'y',merge:'v',H:'y'};
 ${taskProgressScript}
 ${controlLoopScript}
 const clockFormatter=new Intl.DateTimeFormat('en-US',{hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'});
 const time=t=>clockFormatter.format(t);
 const button=(key,title,on=false)=>'<button data-cp="'+esc(key)+'" class="'+(on?'on':'')+'">'+esc(title)+'</button>';
 const color=c=>'var(--'+c+')';
 const fmt=n=>n.toLocaleString('en-US',{maximumFractionDigits:3});
 let monitoring=false, reporting=false, healthOpen=false;
 ${healthScript}
 ${reportScript}
 ${monitorScript}
 let dashboardSeq=0,live=false;
 function pauseDashboard(){
   if(live)vscode.postMessage({type:'pauseDashboard'});
   live=false;
 }
 function request(){
   if(healthOpen||reporting||root.hidden||document.hidden||playing||dialog.open){pauseDashboard();return;}
   if(monitoring){pauseDashboard();vscode.postMessage({type:'readMonitor'});return;}
   live=true;
   vscode.postMessage({type:'readDashboard',seq:++dashboardSeq});
 }
 function stop(){clearTimeout(timer);playing=false;}
 function switchView(old){
   stop();root.hidden=old;$('oldFlow').hidden=!old;
   if(!old){if(healthOpen)readHealth();else if(reporting&&!rpData)readReport();else request();}else {pauseDashboard();render();}
 }
 $('cpLegacy').onclick=()=>switchView(true);
 $('showCockpit').onclick=()=>switchView(false);
 $('cpRefresh').onclick=()=>{stop();status.textContent='Refreshing…';if(healthOpen)readHealth();else if(reporting)readReport();else request()};
 const lifetime=new AbortController();
 const flowTimers=new Set();
 document.addEventListener('visibilitychange',request,{signal:lifetime.signal});
 dialog.addEventListener('close',()=>{if(!healthOpen&&!reporting&&!monitoring)request();},{signal:lifetime.signal});
 const poll=window.setInterval(request,refreshMs);
 window.addEventListener('pagehide',()=>{
   lifetime.abort();window.clearInterval(poll);stop();pauseDashboard();
   for(const id of flowTimers)clearTimeout(id);
   flowTimers.clear();
 },{once:true});
 function trends(){
   const values=Array.from({length:4},()=>Array(60).fill(0)), base=data.untilMs-3600000;
   const history=data.performanceRecords??data.records;
   for(const r of history){
     const end=r.end??data.untilMs;
     if(end<base)continue;
     for(let i=Math.max(0,Math.floor((r.start-base)/60000));i<60&&base+i*60000<end;i++){
       const a=base+i*60000;
       values[['E','M','T','merge'].includes(r.node)?1:0][i]+=Math.max(0,Math.min(a+60000,end)-Math.max(a,r.start))/1000;
     }
     if(r.end!==null){
       const i=Math.floor((r.end-base)/60000);
       values[2][i]+=r.output||0;
       if(data.usdToJpy)values[3][i]+=(r.costJpy||0)/data.usdToJpy;
     }
   }
   return '<div class="box sparks">'+['AI stages · s','Automation · s','Output tokens','API equivalent · USD'].map((name,i)=>{
     const v=values[i], max=Math.max(...v), c=color(['b','g','v','y'][i]);
     const pts=v.map((n,j)=>(j*4)+','+(41-38*n/(max||1))).join(' ');
     return '<div><div class="bar">'+name+'<small class="space">1 min</small></div>'+
       (!history.length||i===3&&!data.usdToJpy?'<p class="muted">No data</p>':'<svg viewBox="0 0 236 45"><polyline fill="none" stroke="'+c+'" stroke-width="1.5" points="'+pts+'">'+v.map((n,j)=>'<title>'+time(base+j*60000)+' '+fmt(n)+'</title>').join('')+'</polyline></svg><small class="bar">'+time(base).slice(0,5)+'<span class="space">Max '+fmt(max)+'</span><span class="space">'+time(data.untilMs).slice(0,5)+'</span></small>')+'</div>';
   }).join('')+'</div>';
 }
 function shortName(id){
   if(id.startsWith('chat-')){
     const title=data.turns.find(c=>c.taskId===id)?.title;
     return title?(title.length>10?title.slice(0,9)+'…':title):'Chat '+id.slice(-8);
   }
   const parts=id.split('-');
   const token=parts.find(p=>p.length>2&&nameIds.every(other=>other===id||!other.split('-').includes(p)));
   const name=token&&parts.length>1?token[0].toUpperCase()+token.slice(1):id;
   return name.length>12?name.slice(0,11)+'…':name;
 }
 function stateName(state){
   if(state==='POST_VERIFY')return 'Finishing verification';
   return ({IMPLEMENTING:'Implementing',REVIEWING:'Auditing',MERGING:'Merging',INTEGRATION_VERIFYING:'Testing integration',INTEGRATION_REVIEWING:'Auditing product',READY_TO_PROMOTE:'Ready to merge',COLLECTING:'Awaiting integration',STAGING:'Staging',INTEGRATION_HELD:'Merge held · Uncommitted changes',DEPENDENCY_WAIT:'Waiting for dependencies',VERIFY_FAILED:'Verification failed',BLOCKED:'Blocked',BLOCKED_ON_RULING:'Awaiting ruling',AWAITING_HUMAN_APPROVAL:'Awaiting decision',AWAITING_DESIGN_APPROVAL:'Awaiting design approval',AWAITING_SCOPE_CHANGE:'Awaiting write scope review',AWAITING_MERGE_APPROVAL:'Awaiting merge approval',PAUSED:'Paused',IMPL_QUEUED:'Implementation queued',MERGE_QUEUED:'Merge queued',REVIEW_QUEUED:'Audit queued',STAGED:'Awaiting integration',RUNNING:'Running',PASSED:'Passed',FAILED:'Failed',HALTED:'Halted'})[state]||state;
 }
 function badge(t){
   return '<b>'+esc(shortName(t.id))+'</b> <span class="good" title="Passed">↑ '+(Number(t.passed)||0)+'</span> <span class="bad" title="Failed">↓ '+(Number(t.failed)||0)+'</span>';
 }
 function position(t,snapshot){
   const run=snapshot.records.findLast(r=>r.taskId===t.id&&r.outcome==='RUNNING');
   if(t.awaitingHuman)return run?.node||'H';
   if(t.state==='INTEGRATION_VERIFYING')return 'T';
   if(t.state==='INTEGRATION_REVIEWING')return 'product';
   if(t.state==='READY_TO_PROMOTE')return 'merge';
   if(snapshot.chatTimeline?.some(r=>r.taskId===t.id&&r.end===null))return 'R';
   if(t.chatRun)return run?.node||(/coord_inspect/.test(t.chatRun.status)?'R':'PdM');
   return run?.node||({IMPLEMENTING:'A',REVIEWING:'Q',MERGING:'merge',INTEGRATION_HELD:'merge',AWAITING_DESIGN_APPROVAL:'H',AWAITING_SCOPE_CHANGE:'H',AWAITING_MERGE_APPROVAL:'H',AWAITING_HUMAN_APPROVAL:'H'})[t.state];
 }
 function activities(){
   return [...data.turns.flatMap(c=>[
       {taskId:c.taskId,at:c.start,text:'Chat started'},
       ...(c.end?[{taskId:c.taskId,at:c.end,text:'Chat · '+c.status}]:[])
     ]),
     ...(data.chatTimeline||[]).filter(r=>r.end!==null).map(r=>({taskId:r.taskId,at:r.start,text:'Chat inspection started'})),
     ...(data.activityRecords?[]:data.chatInspections||[]).map(r=>({...r,text:(r.stage==='environment'?'Environment':'Chat inspection')+' · '+stateName(r.outcome)})),
     ...(data.activityTransitions||data.transitions).map(t=>({...t,text:label(data.edges.find(e=>e.source===t.source)?.key)})),
     ...(data.activityRecords||data.records).map(r=>({id:r.id,at:r.at??r.end??r.start,taskId:r.taskId,text:(r.stage==='coord_inspect'?'Chat inspection':names[r.node])+' · '+stateName(r.outcome)}))]
     .sort((a,b)=>b.at-a.at);
 }
 function line(a){
   const tag=button('task:'+a.taskId,a.taskId.startsWith('chat-')&&/Integration|Product audit|Merge/.test(a.text)?'Integration batch '+a.taskId.slice(-8):shortName(a.taskId),a.taskId===filter);
   return '<div class="entry"><small>'+time(a.at)+'</small> '+tag+' '+esc(a.text)+'</div>';
 }
 function lanes(){
   const shared=data.sharedTimeline||[];
   const inspections=data.chatTimeline||[];
   const ids=[...new Set([...data.tasks.map(t=>t.id),...data.turns.map(r=>r.taskId),...inspections.map(r=>r.taskId)])];
   const start=Math.min(data.untilMs-3600000,...[...data.records,...shared,...inspections,...data.turns].map(r=>Math.max(data.fromMs,r.start)));
   const scale=x=>100*Math.max(0,x-start)/(data.untilMs-start);
   const lane=(name,rows)=>'<div class="lane"><span>'+name+'</span><svg>'+rows.map(r=>'<rect x="'+scale(r.start)+'%" width="'+Math.max(.12,scale(r.end??data.untilMs)-scale(r.start))+'%" height="18" fill="'+color(colors[r.node])+'" opacity="'+(r.end===null?.5:1)+'"><title>'+esc(r.caption||names[r.node])+' '+time(r.start)+' – '+(r.end?time(r.end):'In progress')+'</title></rect>').join('')+'</svg></div>';
   return '<div class="entry"><div class="bar">'+button('lane:','All tasks',!timeline)+ids.map(id=>button('lane:'+id,id.startsWith('chat-')?shortName(id):id,id===timeline)).join('')+'</div><div class="lane"><small>Pale bars are active</small><small class="bar">'+time(start)+'<span class="space">'+time(data.untilMs)+'</span></small></div>'+
   ids.filter(id=>!timeline||timeline===id).map(id=>{
     const turns=data.turns.filter(c=>c.taskId===id).map(c=>({...c,node:'PdM',caption:'PdM chat response',end:c.end??null}));
     const checks=inspections.filter(r=>r.taskId===id);
     let chatRows='';
     if(turns.length||checks.length){
       const title=esc(shortName(id));
       chatRows=(turns.length?lane(title+' · Response',turns):'')+(checks.length?lane(title+' · Research',checks):'');
     }
     const t=data.tasks.find(t=>t.id===id);

     const rows=data.records.filter(r=>r.taskId===id&&!checks.some(c=>c.id===r.id));
     if(!t||(!rows.length&&chatRows))return chatRows;
     return chatRows+'<details data-open="'+esc(t.id)+'"><summary>'+lane(badge(t),rows)+'</summary>'+[...new Set(rows.map(r=>r.node))].map(n=>lane(names[n],rows.filter(r=>r.node===n))).join('')+button('history:'+t.id,'Run history')+'</details>';
   }).join('')+shared.filter(r=>!timeline||r.members.includes(timeline)).map(r=>{
     const seconds=Math.floor(((r.end??data.untilMs)-r.start)/1000);
     const duration=Math.floor(seconds/60)+'m '+seconds%60+'s';
     const members=r.members.map(shortName).join(' · ');
     return lane('<b>Shared · '+esc(names[r.node])+'</b><br><small title="'+esc(r.members.join(' / '))+'">'+esc(members)+'<br>'+duration+(r.end===null?' elapsed':'')+'</small>',[r]);
   }).join('')+'</div>';
 }
 function taskStage(t){
   const running=t.place&&t.place!=='H'&&(t.awaitingHuman||t.state==='IMPLEMENTING');
   const stage=running?names[t.place]+' in progress':stateName(t.state);
   return t.awaitingHuman&&t.state!=='AWAITING_HUMAN_APPROVAL'?stage+' · Decision pending':stage;
 }
 function taskButton(t){
   const stage=taskStage(t);
   const text=t.place?progressIcon(t)+'<b>'+esc(shortName(t.id))+'</b> '+t.progress.text+' '+(stage.startsWith(names[t.place])?'':esc(names[t.place])+' · ')+esc(stage):badge(t)+' '+esc(stage);
   return '<button data-cp="task:'+esc(t.id)+'" title="'+esc(t.progressTitle||t.id)+'" class="cp-task'+(filter===t.id?' on':'')+'">'+text+'</button>';
 }
 function projectWorkerList(){
   if(!Array.isArray(data.projectWorkers)||!data.projectWorkers.length)return '';
   const labels=new Map(Object.entries({PENDING:'Awaiting approval',RUNNING:'Running',SUCCEEDED:'Completed',FAILED:'Failed',UNKNOWN:'Unconfirmed',REJECTED:'Rejected',RESUMABLE:'Resumable'}));
   return '<section class="box"><header>Project workers <small>'+data.projectWorkers.length+'</small></header><div class="cp-worker-list">'+data.projectWorkers.map(w=>{
     const title=data.tasks.find(t=>t.sourceChatId===w.sessionId)?.sourceChatTitle||w.sessionId;
     const status=w.status==='SUCCEEDED'?'good':w.status==='FAILED'||w.status==='UNKNOWN'?'bad':'';
     const info=w.status==='PENDING'?'Review the request in chat':w.status==='RESUMABLE'?'Resume retrieval in chat':w.status==='UNKNOWN'?'Resubmission paused · Retrieve by existing ID in chat':'';
     return '<div class="entry"><div class="bar"><b>'+esc(w.id)+'</b><span class="'+status+'">'+esc(labels.get(w.status)||'Unknown state')+'</span><small class="space">'+esc(w.cost)+' '+esc(w.unit)+'</small></div>'+
       '<small>'+esc(title)+'</small><div>'+esc(w.description)+'</div><div>'+esc(w.detail||'')+'</div>'+
       (w.status==='SUCCEEDED'?'<small>Output '+esc(w.output)+'</small>':'')+(info?'<small>'+info+'</small>':'')+'</div>';
   }).join('')+'</div></section>';
 }
 function attentionGroups(tasks){
   const groups=new Map(), titles=new Set(), duplicate=new Set();
   for(const t of tasks){
     if(!t.awaitingHuman&&!/INTEGRATION_HELD|BLOCKED|FAILED|AWAITING|PAUSED/.test(t.state))continue;
     const id=t.sourceChatId||(t.externalMain?'orchestrator-main':'');
     if(!groups.has(id)){
       const title=id==='orchestrator-main'?'CLI and external tools (main)':id?(t.sourceChatTitle||id):'Unknown parent chat';
       if(titles.has(title))duplicate.add(title);
       titles.add(title);
       groups.set(id,{title,children:[]});
     }
     groups.get(id).children.push(t);
   }
   if(!groups.size)return '<div class="entry muted">No blocked tasks or pending decisions</div>';
   return [...groups].map(([id,{title,children}])=>{
     const key='parent:'+id;
     const label=esc(title)+(id&&duplicate.has(title)?' <small>'+esc(id)+'</small>':'');
     const rows=children.map(t=>{
       const state=taskStage(t);
       let hint='';
       if(t.awaitingHuman)hint=id&&id!=='orchestrator-main'?'Review the options at the top of the original chat and select Respond to request.':'Run “Crucible: Respond to PdM Decision Request” in the Command Palette and select the task.';
       else if(id==='orchestrator-main')hint=t.state==='AWAITING_MERGE_APPROVAL'?'Check the diff and audit results before approving the merge from the CLI.':'Select the task name to view its history and run crucible queue status --all to check its status.';
       return '<div class="entry bar">'+button('history:'+t.id,t.id.startsWith('chat-')?shortName(t.id):t.id)+'<b class="bad">'+esc(state)+'</b></div>'
         +(hint?'<div class="entry muted">'+hint+'</div>':'');
     }).join('');
     return '<details class="cp-parent" data-open="'+esc(key)+'" open><summary data-cp="'+esc(key)+'" title="'+esc(id||title)+'"><span>'+label+'</span><small class="space">'+children.length+'</small></summary><div class="cp-children">'+rows+'</div></details>';
   }).join('');
 }
 function draw(arrivals=new Set(),animate=false){
   if(!data)return;
   const scroll=content.querySelector('.scroll')?.scrollTop||0;
   const open=new Map([...content.querySelectorAll('details[data-open]')].map(d=>[d.dataset.open,d.open]));
   const focus=document.activeElement?.dataset?.cp;
   const list=data.tasks;
   const history=activities();
   nameIds=[...new Set([...list.map(t=>t.id),...history.map(a=>a.taskId)])];
   if(!nameIds.includes(filter))filter='';
   if(!nameIds.includes(timeline))timeline='';
   const feed=history.filter(a=>!filter||a.taskId===filter);
   const extra=list.filter(t=>!t.place||list.some(v=>v!==t&&v.place===t.place))
     .sort((a,b)=>(a.place||'~').localeCompare(b.place||'~')||(a.ringIndex??0)-(b.ringIndex??0));
   const inspections=data.records.filter(r=>!r.outsideRole&&r.stage==='coord_inspect');
   const inspectionSummary=data.inspectionPolls==null?'':'<div class="entry muted" title="Only completed polls since recording began are counted. Each batch counts as one poll. Research includes Scout.">Chat inspection '+inspections.length+' (running '+inspections.filter(r=>r.outcome==='RUNNING').length+') · Polls '+(Number(data.inspectionPolls)||0)+' · Scout '+data.records.filter(r=>!r.outsideRole&&r.stage==='scout').length+'</div>';
   content.innerHTML=trends()+'<div class="grid"><div><section class="box"><header>Control loop <small>Counts and utilization over 24h</small><small class="space" id="cpMode">● Live</small>'+button('play','▷ Replay history')+'</header>'+
   '<div class="entry muted cp-key" id="cpNow">'+legend+'</div>'+
   '<div class="entry">Human ⇄ <b>PdM</b> ⇄ Control <small>Arrows show current routes. Request and response counts include earlier records.</small></div>'+
   inspectionSummary+
   '<div class="map">'+graph(arrivals,animate)+'</div>'+(extra.length||!list.length?'<div class="entry bar">'+(extra.map(taskButton).join('')||'No active development stages')+'</div>':'')+'</section>'+
   '<details class="box" data-open="@lanes"><summary>Execution timeline <small>Task summary</small></summary>'+lanes()+'</details></div>'+
   '<aside><section class="box"><header>Decisions and reviews</header>'+attentionGroups(list)+'<div class="entry">'+button('legacy','Open per-chat controls →')+'</div></section>'+
   projectWorkerList()+
   '<section class="box"><header>Recent activity <small>Last 24 hours</small><span class="space"></span>'+button('clear',filter?'Clear filter':'All tasks',!filter)+'</header><div class="scroll">'+(feed.slice(0,50).map(line).join('')||'<div class="entry muted">No records in this interval</div>')+'</div></section>'+
   '<div class="entry muted">One-minute intervals over the last hour. AI time sums parent stages. Output and USD are recorded at completion. USD estimates use the configured JPY exchange rate.<br>Role totals cover listed chats and active tasks without a parent chat. They include completed work and retries, counting shared stages once. PdM totals include saved and ongoing chats and recorded consultations for automated decisions. In-chat research also counts toward Research. Removed chats are excluded. Hover over a ring for task totals.<br>Progress compares elapsed time with the median successful duration over 24 hours. Chat replies use the five most recent replies in the last hour. Live progress stops at 95%. Dotted rings indicate waiting or fewer than three successes.<br>Each stage shows up to four rings. Concurrent tasks are listed below. Idle rings show 24-hour utilization.<br>Live mode shows the latest transition per task. Integration reports light up for success, pending approval or failure, including completed tasks. Replay pauses live updates.<br>The feed shows the latest 50 events. Select a badge to filter or a stage or arrow for history.</div></aside></div>';
   for(const d of content.querySelectorAll('details[data-open]'))d.open=open.get(d.dataset.open)??d.open;
   content.querySelector('.scroll').scrollTop=scroll;
   if(focus)[...content.querySelectorAll('[data-cp]')].find(el=>el.dataset.cp===focus)?.focus({preventScroll:true});
 }
 function flowEvents(since){
   const keys=new Map(data.edges.filter(e=>e.source&&Object.hasOwn(routes,e.key)).map(e=>[e.source,e.key]));
   return data.transitions.filter(t=>t.at>=since&&keys.has(t.source)&&(!filter||t.taskId===filter))
     .map(t=>({...t,key:keys.get(t.source)}));
 }
 function illuminate(key){
   const path=$('route-'+key), group=path.parentElement;
   group.classList.add('cp-current');
   clearTimeout(group.flowTimer);
   flowTimers.delete(group.flowTimer);
   function afterFlow(fn){
     const id=setTimeout(()=>{flowTimers.delete(id);fn();},1050);
     flowTimers.add(id);
     return id;
   }
   group.flowTimer=afterFlow(()=>group.classList.remove('cp-current'));
   if(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches)return;
   const dot=document.createElementNS('http://www.w3.org/2000/svg','g');
   dot.setAttribute('class','cp-flow');
   dot.setAttribute('aria-hidden','true');
   dot.setAttribute('color',color(routes[key][1]));
   dot.innerHTML='<circle r="10" fill="currentColor" opacity=".3"/><circle r="5" fill="white" stroke="currentColor" stroke-width="2"/>'+
     '<animateMotion dur="1s" begin="indefinite" fill="freeze" path="'+path.getAttribute('d')+'"/>';
   const svg=path.ownerSVGElement;
   svg.insertBefore(dot,svg.querySelector('.cp-node'));
   dot.lastElementChild.beginElement();
   afterFlow(()=>dot.remove());
 }
 function resumeLive(){stop();draw();request();}
 function play(){
   if(playing){resumeLive();return;}
   const events=flowEvents(data.fromMs);
   if(!events.length){$('cpNow').textContent='No recorded transitions to replay';return;}
   draw();
   playing=true;
   pauseDashboard();
   $('cpMode').textContent='Replaying history';
   $('cpMode').classList.add('cp-history');
   content.querySelector('[data-cp="play"]').textContent='■ Stop and return to live mode';
   let i=0;
   function tick(){
     const e=events[i++];
     if(!e){resumeLive();return;}
     $('cpNow').textContent=time(e.at)+' '+e.taskId+' '+label(e.key)+' '+i+' / '+events.length;
     illuminate(e.key);
     timer=setTimeout(tick,events[i]?Math.max(180,Math.min(1100,(events[i].at-e.at)/100)):1250);
   }
   tick();
 }
 function detail(kind,id){
   const edge=data.edges.find(e=>e.key===id);
   const title=kind==='node'?names[id]:kind==='edge'?label(id):id;
   const summary=kind==='edge'||kind==='node'?content.querySelector('[data-cp="'+kind+':'+id+'"]')?.getAttribute('aria-label'):'';
   const rows=kind==='node'&&id==='PdM'?
     data.turns.map(t=>({at:t.start,taskId:t.taskId,text:'Chat response · '+t.status,id:t.taskId})):
     kind==='edge'||kind==='node'&&id==='H'?
     data.transitions.filter(t=>kind==='edge'?t.source===edge.source:['human_decision','human_decision_request'].includes(t.source)).map(t=>({...t,text:t.outcome||t.source})):
     data.records.filter(r=>kind==='node'?!r.outsideRole&&r.node===id:r.taskId===id).map(r=>({...r,at:r.start,text:r.stage+' '+r.outcome+' '+fmt(r.elapsedMs/1000)+'s'}));
   dialog.innerHTML='<header>'+esc(title)+' · Run history<span class="space"></span>'+button('close','Close')+'</header>'+
     (summary?'<div class="entry">'+esc(summary)+'</div>':'')+(kind==='node'?progressRows(id):'')+
     (rows.sort((a,b)=>b.at-a.at).map(r=>'<div class="entry">'+time(r.at)+' '+esc(r.taskId)+' '+esc(r.text)+'<br><small>'+esc(r.id)+'</small></div>').join('')||'<div class="entry">No matching records</div>');
   pauseDashboard();
   dialog.showModal();
 }
 function act(e){
   const el=e.target.closest('[data-cp]');
   if(!el)return;
   const [kind,id]=el.dataset.cp.split(':');
   if(kind==='parent')return;
   if(kind==='play'){play();return;}
   const wasPlaying=playing;
   stop();
   if(kind==='legacy'){switchView(true);return;}
   if(kind==='close'){dialog.close();return;}
   if(kind==='task'||kind==='ring')filter=filter===id?'':id;
   else if(kind==='clear')filter='';
   else if(kind==='lane')timeline=id;
   else {draw();detail(kind,id);return;}
   draw();
   if(wasPlaying)request();
 }
 root.addEventListener('click',act,{signal:lifetime.signal});
 root.addEventListener('keydown',e=>{if(['Enter',' '].includes(e.key)&&e.target.matches('g[role=button]')){e.preventDefault();act(e)}},{signal:lifetime.signal});
 window.addEventListener('message',e=>{
   if(healthOpen){if(e.data?.type==='health'||e.data?.type==='healthSaved')receiveHealth(e.data);return;}
   if(root.hidden||playing||dialog.open)return;
   if(reporting){if(e.data?.type==='report')receiveReport(e.data);return;}
   if(monitoring){if(e.data?.type==='monitor')receiveMonitor(e.data.data);return;}
   if(!live||document.hidden||e.data?.type!=='dashboard'||(e.data.seq!==undefined&&e.data.seq!==dashboardSeq))return;
   const d=e.data.data;
   if(!d||!Number.isFinite(d.untilMs)||!['records','nodes','tasks','edges','transitions'].every(k=>Array.isArray(d[k]))){
     status.textContent='Could not load records. Check the CLI version and workspace history.'+(data?' Last updated '+time(data.untilMs):'');
     return;
   }
   if(lastObservation&&d.untilMs<lastObservation.at)return;
   const tasks=d.tasks.slice();
   for(const chatRun of d.chatRuns||[]){
     const index=tasks.findIndex(t=>t.id===chatRun.taskId);
     if(index>=0)tasks[index]={...tasks[index],chatRun};
     else tasks.push({id:chatRun.taskId,chatRun,state:'RUNNING',passed:0,failed:0});
   }
   data={...d,tasks:tasks.map(t=>({...t,place:position(t,d)})),turns:[...(d.chatRuns||[]),...(d.recentRequests||[])]};
   prepareProgress(data.tasks,d);
   status.textContent='Load covers the entire repository over the last hour. Stage totals include listed chats and active tasks without a parent chat. Only active tasks are shown. Last updated '+time(d.untilMs)+' / Refreshes on changes and every 15 seconds';
   const previous=lastObservation;
   if(previous&&d.untilMs<=previous.at){draw();return;}
   const places=new Map(data.tasks.map(t=>[t.id,t.place]));
   lastObservation={at:d.untilMs,places};
   if(!previous||document.hidden){draw();return;}
   // Two snapshots establish the destination, never the route between them.
   const arrivals=new Set();
   if(d.untilMs-previous.at<=2*refreshMs){
     for(const [task,place] of places){
       if(place&&place!==previous.places.get(task)&&(!filter||filter===task))arrivals.add(task);
     }
   }
   draw(arrivals,true);
   const fresh=flowEvents(Math.max(previous.at,d.untilMs-refreshMs));
   // Coalesce by task before grouping directions. Replay retains the complete history.
   const latest=new Map();
   for(const event of fresh){
     if(!latest.has(event.taskId)||latest.get(event.taskId).at<=event.at)latest.set(event.taskId,event);
   }
   const directions=new Set();
   for(const event of latest.values()){
     const destination=data.edges.find(edge=>edge.key===event.key)?.to;
     const place=places.get(event.taskId);
     const activeWithoutStage=!place&&data.tasks.some(t=>t.id===event.taskId&&t.state==='ACTIVE');
     if(event.key==='mergeReport'||place===destination||activeWithoutStage)directions.add(event.key);
   }
   for(const key of directions)illuminate(key);
 },{signal:lifetime.signal});
 request();
}
mountCockpit();
`;
