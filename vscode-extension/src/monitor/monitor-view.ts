export const monitorCss = `
#cockpit .mon-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px}
#cockpit .mon-chart{padding:12px}
#cockpit .mon-sampling{display:flex;align-items:center;flex-wrap:wrap;gap:3px 10px;margin:6px 0 3px}
#cockpit .mon-sampling strong{color:var(--tm-fg)}
#cockpit .mon-sampling .mon-idle{color:var(--y)}
#cockpit .legend{font-size:12px;gap:6px 14px}
#cockpit .legend span{display:inline-flex;gap:5px;align-items:center}
#cockpit .legend svg{width:9px}
#cockpit .mon-detail{display:grid;grid-template-columns:minmax(0,1.65fr) minmax(290px,1fr);gap:12px}
#cockpit .model{padding:12px 16px;overflow-wrap:anywhere}
#cockpit .model svg{height:10px;margin-top:6px;background:var(--tm-bg)}
#cockpit .mon-list{max-height:380px;overflow:auto}
#cockpit .mon-list summary{padding:8px 12px;overflow-wrap:anywhere}
@media(max-width:1050px){#cockpit .mon-grid{grid-template-columns:repeat(2,minmax(0,1fr))}#cockpit .mon-grid>:last-child{grid-column:1/-1}#cockpit .mon-detail{grid-template-columns:1fr}}
@media(max-width:650px){#cockpit .mon-grid{display:block}}
`;

export const monitorScript = String.raw`
 let monitorData,monitorTab=0;
 const monitorMinute=60000;
 const samples=[];
 const observationState={ok:'OS data collected','no-roots':'No matching process IDs',unsupported:'OS monitoring unsupported',unavailable:'Could not collect OS data',unconfirmed:'Process status unknown'};
 const tabs=['Overview','Sessions','Processes','AI and context','Waits and locks','Activity'];
 function selectMonitor(on){
   if(!healthOpen&&!reporting&&monitoring===on)return;
   healthOpen=false;$('cpHealth').classList.remove('on');
   reporting=false;$('cpReport').classList.remove('on');
   stop();monitoring=on;
   $('cpMonitor').classList.toggle('on',on);
   $('cpHome').classList.toggle('on',!on);
   content.innerHTML='';status.textContent='Loading…';
   if(on&&monitorData)drawMonitor();
   if(!on&&data)draw();
   request();
 }
 $('cpHome').onclick=()=>selectMonitor(false);
 $('cpMonitor').onclick=()=>selectMonitor(true);
 function receiveMonitor(d){
   if(!d||!Array.isArray(d.bins)||!d.bins.length||!Number.isFinite(d.until)||!Array.isArray(d.processes)){
     status.textContent='Could not load monitoring data. '+(monitorData?'Last updated '+time(monitorData.sampledAt):'');return;
   }
   const prev=monitorData, persisted=Array.isArray(d.samples), memory=new Map(), deltas=new Map();
   let cpu=null;
   const key=p=>p.pid+'-'+p.born;
   for(const p of d.processes){
     if(!persisted)memory.set(p.name,(memory.get(p.name)||0)+p.bytes/1048576);
     const last=prev?.processes.find(q=>key(q)===key(p));
     if(last&&d.until>prev.until&&d.sampledAt>prev.sampledAt&&d.sampledAt-prev.sampledAt<35000&&p.cpuMs>=last.cpuMs){
       const delta=(p.cpuMs-last.cpuMs)/1000;
       cpu=(cpu??0)+delta;deltas.set(key(p),delta);
     }
   }
   monitorData={...d,deltas,persisted};
   if(persisted){
     // Each report already includes the current sample. Never append it a second time.
     samples.length=0;
     for(const s of d.samples){
       if(s.at>d.bins[0].at&&s.at<=d.until)samples.push({...s,memory:new Map(s.memory)});
     }
   }else{
     // Older CLIs only provide an instantaneous OS observation.
     if(prev?.persisted)samples.length=0;
     samples.push({at:d.until,sampledAt:d.sampledAt,start:prev?.until,memory,cpu});
     while(samples.length&&samples[0].at<=d.bins[0].at)samples.shift();
   }
   status.textContent='Via Crucible · Last '+d.bins.length+' min (1-min intervals) / Last updated '+time(d.sampledAt)+' / Refreshes every 15 seconds '+
    observationState[d.state];
   drawMonitor();
 }
 function stack(title,labels,rows,unit,note){
   const palette=['b','g','v','y','r','m'];
   const valid=rows.filter(r=>r.v!==null);
   const max=Math.max(0,...valid.map(r=>r.v.reduce((a,b)=>a+(b||0),0)));
   const scale=max||1;
   const left=rows[0].at, right=rows.at(-1).at+monitorMinute;
   const x=t=>8+304*(t-left+monitorMinute/2)/(right-left);
   const y=n=>118-105*n/scale;
   let paths='';
   for(let i=0;i<labels.length;i++){
     let seg=[];
     const flush=()=>{
       if(!seg.length)return;
       const c=color(palette[i%palette.length]);
       const upper=seg.map(p=>p[0]+','+p[1]).join(' ');
       paths+='<polygon points="'+upper+' '+seg.slice().reverse().map(p=>p[0]+','+p[2]).join(' ')+'" fill="'+c+'" opacity=".29"/><polyline points="'+upper+'" stroke="'+c+'" stroke-width="1.8" fill="none"/>';
       for(const p of seg)paths+='<circle cx="'+p[0]+'" cy="'+p[1]+'" r="1.65" fill="'+c+'"><title>'+esc(labels[i])+' '+time(p[3])+'–'+time(p[3]+monitorMinute)+' · '+fmt(p[4])+' '+unit+'</title></circle>';
       seg=[];
     };
     for(const r of rows){
       const v=r.v?.[i];
       if(v==null){flush();continue;}
       const base=r.v.slice(0,i).reduce((a,b)=>a+(b||0),0);
       seg.push([x(r.at),y(base+v),y(base),r.at,v]);
     }
     flush();
   }
   return '<section class="box"><header>'+title+'<small class="space">'+(valid.length?'Peak '+fmt(max)+' '+unit:'No data')+'</small></header><div class="mon-chart">'+
    '<svg viewBox="0 0 320 125"><path d="M8 13H312M8 65H312M8 118H312" stroke="var(--tm-border)" fill="none"/>'+
    (paths||'<text x="160" y="57" text-anchor="middle" fill="var(--m)" font-size="10">Waiting for process samples</text>')+
    '</svg><small class="bar">'+time(left)+'<span class="space">'+time(right)+'</span></small>'+
    '<div class="legend">'+labels.map((n,i)=>'<span><b fill="none" class="muted"><svg width="9" height="9" viewBox="0 0 9 9"><rect width="9" height="9" fill="'+color(palette[i%palette.length])+'"/></svg></b>'+esc(n)+'</span>').join('')+'</div><small>'+note+'</small></div></section>';
 }
 function modelRows(models){
   const total=m=>m.input+m.cache+m.output;
   const top=Math.max(1,...models.map(total));
   return models.map(m=>'<div class="model"><div class="bar"><strong>'+esc(m.model)+'</strong><b class="space">'+(m.usd===null?'N/A':'$'+m.usd.toFixed(4))+'</b></div><div class="bar"><span>Input '+fmt(m.input)+'</span><span class="good">Output '+fmt(m.output)+'</span><span>Cache '+fmt(m.cache)+'</span></div>'+
      '<svg>'+[m.input,m.output,m.cache].map((n,i)=>'<rect x="'+100*[0,m.input,m.input+m.output][i]/top+'%" width="'+100*n/top+'%" height="10" fill="'+color(['b','g','v'][i])+'"/>').join('')+'</svg></div>').join('')||'<div class="entry muted">No token records for completed parent stages</div>';
 }
 function drawMonitor(){
   const d=monitorData;
   const open=new Set([...content.querySelectorAll('details[open]')].map(e=>e.dataset.task));
   const snapshots=d.bins.map(()=>null);
   const load=d.bins.map(b=>({at:b.at,v:[b.ai,b.tools,null]}));
   for(const s of samples){
     // For each (start, end] minute, keep the last successful working set.
     const i=d.bins.length-1-Math.floor((d.until-s.at)/monitorMinute);
     if(s.memory.size)snapshots[i]=s;
     if(s.cpu===null)continue;
     for(const b of load){
       const overlap=Math.min(s.at,b.at+monitorMinute)-Math.max(s.start,b.at);
       if(overlap>0)b.v[2]=(b.v[2]||0)+s.cpu*overlap/(s.at-s.start);
     }
   }
   const observed=snapshots.filter(Boolean);
   const names=[...new Set(observed.flatMap(s=>[...s.memory.keys()]))];
   const tools=names.length>6?[...names.slice(0,5),'Other']:names;
   const mem=d.bins.map((b,i)=>{
     const m=snapshots[i]?.memory;
     const v=m?tools.map((k,j)=>j===5&&names.length>6?names.slice(5).reduce((sum,n)=>sum+(m.get(n)||0),0):m.get(k)||0):null;
     return {at:b.at,v};
   });
   const last=observed.at(-1);
   const sampling='<span class="mon-sampling"><strong>'+(d.persisted?'Background sampling':'Legacy CLI · Sampling only while the monitor is open')+'</strong>About every 15 seconds</span>'+
     '<span class="mon-sampling">'+(d.state==='ok'?'':'<b class="mon-idle">'+(observationState[d.state]||'No data')+'</b>')+
     '<span>Last sample '+(last?time(last.sampledAt):'—')+'</span><span>Sampled '+observed.length+' / '+mem.length+' min</span></span>'+
     (d.persisted?'On Windows, samples are collected while the extension is active and matching processes are running. Samples are retained for 24 hours. Gaps indicate missing data.':'Gaps indicate missing data. Closing the cockpit clears the history.');
   const sessions=d.bins.map(b=>({at:b.at,v:[b.design,b.impl,b.review,b.merge]}));
   const row=s=>'<div class="entry">'+s+'</div>';
   const proc=p=>{
     const delta=d.deltas.get(p.pid+'-'+p.born);
     return row('<strong>'+esc(p.name)+'</strong> PID '+p.pid+' '+fmt(p.bytes/1048576)+' MiB<br><small>Parent PID '+p.parent+' · Started '+time(p.born)+' · CPU delta '+(delta==null?'No data':fmt(delta)+' s')+'</small>');
   };
   const live=[...new Set([...d.tasks.map(t=>t.task),...d.sessions.filter(s=>s.status==='RUNNING').map(s=>s.task)])];
   const taskRows=live.map(task=>{
     const ps=d.processes.filter(p=>p.task===task),wait=d.waits.find(w=>w.task===task&&w.state==='waiting');
     const title=wait?'Waiting for lock':!ps.length?'Status unknown':ps.some(p=>d.deltas.get(p.pid+'-'+p.born)>0)?'CPU activity':'Process detected';
     return '<details data-task="'+esc(task)+'" '+(open.has(task)||live.length===1?'open':'')+'><summary>'+esc(task)+' · '+title+'</summary>'+
       (wait?row(esc(wait.lock)+' '+time(wait.start)+' · waiting'):'')+d.tasks.filter(t=>t.task===task).map(t=>row((t.stage==='environment'?'Environment setup and recovery':esc(t.stage))+' · '+time(t.start)+' started · PID '+(t.pid??'unknown'))).join('')+ps.map(proc).join('')+'</details>';
   }).join('')||row('No active stages or sessions');
   const details=[
     ()=>row('Last '+d.bins.length+' min · Sessions '+d.sessions.length+' · Processes '+(d.state==='ok'?d.processes.length:'Unknown')+' · Lock waits '+d.waits.filter(w=>w.state==='waiting').length)+
       row('Execution logs provide durations and session counts. CPU deltas measure differences between successive samples. Memory is the last working set per minute, including shared pages.'),
     ()=>d.sessions.map(s=>row(esc(s.task)+' '+esc(s.lane)+' '+esc(s.status)+' '+time(s.start)+' · started')).join(''),
     ()=>d.processes.map(p=>row(esc(p.task))+proc(p)).join(''),
     ()=>d.tasks.map(t=>row(esc(t.task)+' '+esc(t.model||'No model recorded')+' · Remaining context not measured')).join(''),
     ()=>d.waits.slice().reverse().map(w=>row(esc(w.task)+' '+esc(w.lock)+' '+time(w.start)+' → '+(w.end?time(w.end):w.state==='waiting'?'Waiting':'Release unconfirmed'))).join(''),
     ()=>d.history.map(h=>row(time(h.start)+' '+esc(h.task)+' '+(h.stage==='environment'?'Environment setup and recovery':esc(h.stage))+' '+esc(h.status))).join('')
   ];
   content.innerHTML='<div class="mon-grid">'+
    stack('Processing time',['AI stages','Verification and integration','CPU delta'],load,'s','Cumulative time. CPU deltas overlap with stage durations. Inference time is not measured separately.')+
    stack('Memory by tool',tools,mem,'MiB',sampling)+
    stack('Average concurrent sessions',['Design','Implementation','Review','Integration'],sessions,'sessions','Session seconds per lane divided by 60, including wait time.')+'</div>'+
    '<div class="mon-detail"><section class="box"><header>Tokens by model · Last 24 hours<small class="space">API equivalent (USD)</small></header>'+modelRows(d.models)+'<div class="entry muted">Estimate based on recorded models for completed parent stages and current rates. Cache writes use read rates.</div></section>'+
    '<section class="box"><header>Processes by task</header><div class="mon-list">'+taskRows+'</div></section></div>'+
    '<section class="box"><header>'+tabs.map((v,i)=>'<button class="'+(i===monitorTab?'on':'')+'" data-monitor="'+i+'">'+v+'</button>').join('')+'</header><div class="mon-list">'+(details[monitorTab]()||row('No matching records'))+'</div></section>';
 }
 content.addEventListener('click',e=>{
   const target=e.target.closest('[data-monitor]');
   if(target){monitorTab=Number(target.dataset.monitor);drawMonitor();}
 });
`;
