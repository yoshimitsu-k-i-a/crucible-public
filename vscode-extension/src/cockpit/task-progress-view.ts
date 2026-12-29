// Runs inside the cockpit webview. A ring estimates the current attempt only.
// No timer advances an estimate beyond the latest observation.
export const taskProgressScript = String.raw`
 const {prepareProgress,progressRings,progressIcon,progressRows,cumulativeTime}=(()=>{
   const palette=['b','g','v','y','tm-orange','tm-fg'];
   const capacity=4;
   let previous=new Map();
   function cumulativeTime(tasks){
     let total=null;
     function add(ms){
       if(Number.isFinite(ms)&&ms>=0)total=(total??0)+ms;
     }
     for(const t of tasks){
       // An inspection during a chat reply is already part of the reply.
       if(t.chatRun)add(data.untilMs-t.chatRun.start);
       else add(t.cumulativeMs);
     }
     for(const batch of data.sharedDurations||[]){
       if(tasks.some(t=>batch.members.includes(t.id)))add(batch.elapsedMs);
     }
     if(total===null)return '—';
     const seconds=Math.floor(total/1000);
     return [Math.floor(seconds/3600),Math.floor(seconds/60)%60,seconds%60].map(n=>String(n).padStart(2,'0')).join(':');
   }
   function responseTimings(d){
     const times=(d.recentRequests||[]).filter(r=>r.status==='Responded'&&r.start<r.end&&r.end<=d.untilMs&&r.end>=d.untilMs-3600000)
       .map(r=>r.end-r.start).sort((a,b)=>a-b);
     const n=times.length;
     return {samples:n,medianMs:n?(times[(n-1)>>1]+times[n>>1])/2:0};
   }
   function estimate(t,d,chatTimes){
     const unknown=detail=>({value:null,text:'—',detail});
     if(t.place==='H')return unknown('Awaiting human decision');
     if(/AWAITING|QUEUED|PAUSED|BLOCKED|HELD|FAILED|DEPENDENCY_WAIT/.test(t.state))return unknown(stateName(t.state));
     const shared=(d.sharedTimeline||[]).findLast(r=>r.node===t.place&&r.end===null&&r.members.includes(t.id));
     const span=shared||d.records.findLast(r=>r.taskId===t.id&&r.node===t.place&&r.outcome==='RUNNING'&&r.end===null);
     const run=span||(t.place==='PdM'&&t.chatRun);
     if(!run)return unknown(t.state==='READY_TO_PROMOTE'?'Ready to merge':'No start recorded');
     const elapsed=d.untilMs-run.start, ref=span?d.stageTimings?.[span.stage]:chatTimes;
     if(!Number.isFinite(elapsed)||elapsed<0)return unknown('Unknown start time');
     const phase=span?(shared?'Shared · ':'')+(span.stage||names[t.place]):'Chat responses (last hour, up to five most recent)';
     const basis=phase+' Elapsed '+fmt(Math.floor(elapsed/1000))+'s';
     if(!(ref?.samples>=3&&Number.isFinite(ref.medianMs)&&ref.medianMs>0)){
       return unknown(basis+' Fewer than three successful runs for this stage or no data');
     }
     const value=Math.min(95,Math.floor(100*elapsed/ref.medianMs));
     return {value,attempt:span?.id??run.start,text:value+'%',detail:basis+' Passed '+fmt(ref.samples)+' runs, median '+fmt(ref.medianMs/1000)+'s'+
       (elapsed>ref.medianMs?' (above median)':'')};
   }
   function prepareProgress(tasks,d){
     const used=new Map(), next=new Map(), chatTimes=responseTimings(d);
     // Keep each task's colour across updates. Resolve collisions on arrival at a busy role.
     const rank=t=>previous.get(t.id)?.place===t.place?previous.get(t.id).index:Number.MAX_SAFE_INTEGER;
     const active=tasks.filter(t=>t.place).sort((a,b)=>rank(a)-rank(b));
     for(const t of active){
       const local=used.get(t.place)||[];
       const old=previous.get(t.id);
       const preferred=old?.tint||colors[t.place];
       // A selected overflow task can occupy the innermost slot.
       const reserved=local.slice(0,capacity-1);
       t.tint=!local.includes(preferred)?preferred:palette.find(c=>!local.includes(c))||palette.find(c=>!reserved.includes(c));
       t.ringIndex=local.length;
       local.push(t.tint);
       used.set(t.place,local);
       t.progress=estimate(t,d,chatTimes);
       if(t.progress.attempt!=null&&old?.attempt===t.progress.attempt&&old.value<t.progress.value){
         t.progress.before=old.value;
       }
       next.set(t.id,{place:t.place,tint:t.tint,index:t.ringIndex,attempt:t.progress.attempt,value:t.progress.value});
       t.duration=cumulativeTime([t]);
       t.progressTitle=t.id+' · '+names[t.place]+' · '+(t.progress.value===null?'No estimate':'Estimate '+t.progress.text)+' · '+t.progress.detail+' · Total '+t.duration;
     }
     previous=next;
   }
   function arcs(t,r,width,animate=false){
     const {value,before}=t.progress;
     const circle='<circle r="'+r+'" fill="none" stroke="currentColor" stroke-width="'+width+'"';
     if(value===null)return circle+' opacity=".74" stroke-dasharray="2 5"/>';
     const motion=animate&&before!=null&&!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches?
       '<animate attributeName="stroke-dasharray" from="'+before+' 100" to="'+value+' 100" dur=".55s"/>':'';
     return circle+' opacity=".19"/>'+(value>0?circle+' stroke-linecap="round" pathLength="100" stroke-dasharray="'+value+' 100" transform="rotate(-90)">'+motion+'</circle>':'');
   }
   function progressRings(tasks,task,r,animate){
     const visible=tasks.slice(0,capacity);
     if(!visible.includes(task))visible[capacity-1]=task;
     const step=visible.length===4?4.5:6;
     const width=visible.length===4?3.2:4.3;
     return visible.map((t,i)=>{
       const radius=r+5-i*step;
       const selected=t.id===filter;
       return '<g class="cp-ring" role="button" tabindex="0" data-cp="ring:'+esc(t.id)+'" aria-label="'+esc(t.progressTitle)+'" aria-pressed="'+selected+
         '" color="'+color(t.tint)+'" opacity="'+(filter&&!selected ? .38 : 1)+'">'+
         '<title>'+esc(t.progressTitle)+'</title><circle r="'+radius+'" fill="none" stroke="transparent" stroke-width="'+step+'"/>'+
         arcs(t,radius,width,animate)+'</g>';
     }).join('');
   }
   function progressIcon(t){
     return '<svg class="cp-mini" viewBox="-10 -10 20 20" aria-hidden="true" color="'+color(t.tint)+'">'+arcs(t,8,3)+'</svg>';
   }
   function progressRows(id){
     const tasks=data.tasks.filter(t=>t.place===id).sort((a,b)=>a.ringIndex-b.ringIndex);
     if(!tasks.length)return '';
     return '<div class="entry"><strong>Current stage · Estimated progress</strong><small> Capped at 95% while running</small></div>'+
       tasks.map(t=>'<div class="entry"><div class="bar">'+progressIcon(t)+'<b>'+esc(t.id)+' '+t.progress.text+'</b> Total '+t.duration+'</div><small>'+esc(t.progress.detail)+'</small></div>').join('');
   }
   return {prepareProgress,progressRings,progressIcon,progressRows,cumulativeTime};
 })();
`;
