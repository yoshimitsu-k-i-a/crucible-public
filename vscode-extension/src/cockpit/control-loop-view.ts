// A and Q sit at the intersections of the orchestration and local repair loops.
const bearings = { PdM: -90, R: -45, A: 10, Q: 80, T: 135, product: 180, merge: 225 };
type Role = keyof typeof bearings;
const roles = Object.keys(bearings) as Role[];
const orbit = 260;
const local = { center: 571, radius: 179 };
const angle = (role: Role) => bearings[role] * Math.PI / 180;
function polar(theta: number, distance: number, offset = 0, center = 350) {
  return [
    Math.round(center + distance * Math.cos(theta) - offset * Math.sin(theta)),
    Math.round(center + distance * Math.sin(theta) + offset * Math.cos(theta)),
  ];
}
const humanY = -105;
const coords = { O: [350, 350], H: [350, humanY], M: polar(Math.PI / 4, local.radius, 0, local.center), ...Object.fromEntries(roles.map(id => [id, polar(angle(id), orbit)])) };

// Offset paired directions perpendicular to the spoke, and clip both ends
// to the rings so the arrowheads remain visible at every angle.
function spoke(role: Role, inward: boolean, offset = 0) {
  const at = (distance: number) => polar(angle(role), distance, offset);
  const hub = at(Math.sqrt(94 ** 2 - offset ** 2));
  const rim = at(orbit - Math.sqrt(70 ** 2 - offset ** 2));
  return inward ? 'M' + rim + 'L' + hub : 'M' + hub + 'L' + rim;
}

function arc(from: number, to: number, radius = orbit, ring = orbit, center = 350) {
  const direction = Math.sign(to - from);
  const gap = Math.acos((radius ** 2 + ring ** 2 - 70 ** 2) / (2 * radius * ring));
  const start = polar(from + direction * gap, radius, 0, center);
  const end = polar(to - direction * gap, radius, 0, center);
  return 'M' + start + 'A' + radius + ' ' + radius + ' 0 0 ' + (direction > 0 ? 1 : 0) + ' ' + end;
}

function mainArc(from: Role, to: Role) {
  return arc(angle(from), angle(to));
}

function localArc(from: number, to: number, radius = local.radius) {
  return arc(from * Math.PI / 180, to * Math.PI / 180, radius, local.radius, local.center);
}

// A and Q also communicate directly. Give each direction a lane clear of M.
const routes = {
  // Keep a single recorded decision per direction. Each path enters the PdM ring
  // before passing behind its opaque face and emerging on the other side.
  request: ['Decision', 'b', spoke('PdM', false, -15) + 'L335,' + (humanY + 69), 287, -4],
  answer: ['Response', 'b', 'M365,' + (humanY + 69) + 'L365,' + (350 - orbit - 69) + 'L365,257', 405, -4],
  investigation: ['Research', 'b', spoke('R', false, -15), 435, 240, -45],
  report: ['Report', 'b', spoke('R', true, 15), 483, 280, -45],
  dispatch: ['Assignment', 'b', spoke('A', false, -16), 497, 338, 10],
  scope: ['Scope query', 'y', spoke('A', true, 16), 481, 405, 10],
  verify: ['Verify', 'g', localArc(-79, 45), 715, 531, 73],
  verifyReturn: ['Revise', 'r', localArc(45, -79, 216), 801, 511, 73],
  audit: ['Audit', 'g', localArc(45, 169), 526, 720, 16],
  integration: ['Integration', 'g', mainArc('Q', 'T'), 264, 629, -16],
  productAudit: ['Evaluate', 'g', mainArc('T', 'product'), 80, 463],
  promote: ['Integration', 'g', mainArc('product', 'merge'), 80, 237],
  mergeReport: ['Merge report', 'b', spoke('merge', true), 261, 235, 45],
  submission: ['Submit', 'b', localArc(-79, -191, 153), 455, 449, -45],
  feedback: ['Findings', 'y', 'M447,559 Q485,485 559,447', 524, 518, -45],
  rework: ['Send back', 'r', 'M459,633 Q604,610 633,459', 590, 596, -45],
  integrationFailure: ['Merge failed', 'y', spoke('T', true), 221, 425],
  productFailure: ['Quality report', 'y', spoke('product', true), 208, 332],
};

export const controlLoopCss = `
#cockpit #cpMode{color:var(--g)}
#cockpit #cpMode.cp-history{color:var(--y)}
#cockpit .map{container-type:inline-size;max-width:clamp(640px,66vh,800px);margin:auto}
#cockpit .map svg{overflow:hidden}
#cockpit .map [role=button]:not(.cp-node):focus-visible{outline:2px solid var(--vscode-focusBorder,var(--b));outline-offset:2px}
#cockpit .map .cp-node:focus-visible{outline:none}
#cockpit .map .cp-node:focus-visible .cp-face{stroke-opacity:1;stroke:var(--vscode-focusBorder,var(--b));stroke-width:4;stroke-dasharray:7 3}
#cockpit .cp-key{display:flex;gap:6px 16px;flex-wrap:wrap;align-items:center}
#cockpit .cp-key span{display:inline-flex;gap:6px;align-items:center}
#cockpit .cp-key i{width:17px;border-top:3px solid var(--b)}
#cockpit .cp-key .cp-back{border-top:2px dashed var(--r)}
#cockpit .cp-key .cp-load{width:12px;height:12px;border:2px solid var(--g);border-left-color:var(--tm-border);border-radius:50%}
#cockpit .cp-key .cp-fail{width:11px;height:11px;border:1px solid var(--r);border-radius:50%;background:color-mix(in srgb,var(--r) 40%,transparent)}
#cockpit .cp-route text{paint-order:stroke;stroke:var(--p);stroke-width:5px;stroke-linejoin:round}
#cockpit .cp-route .cp-idle,#cockpit .cp-small{display:none}
#cockpit .cp-route:is(:hover,:focus-visible,.cp-current){opacity:1}
#cockpit .cp-route:is(:hover,:focus-visible,.cp-current) .cp-idle{display:block;fill:currentColor}
#cockpit .cp-route:is(:hover,:focus-visible,.cp-current) .cp-line{filter:drop-shadow(0 0 3px currentColor)}
#cockpit .cp-node:is(:hover,:focus-visible) .cp-face{stroke-width:3}
#cockpit .cp-face.cp-busy{filter:drop-shadow(0 0 5px color-mix(in srgb,var(--g) 35%,transparent))}
#cockpit .cp-ring:hover,#cockpit .cp-ring:focus-visible{opacity:1;filter:drop-shadow(0 0 3px currentColor)}
#cockpit .map .cp-ring:focus-visible{outline:none}
#cockpit .cp-ring:focus-visible circle:first-of-type{stroke:var(--vscode-focusBorder,var(--b));opacity:.55}
#cockpit .cp-task{display:inline-flex;gap:5px;align-items:center;flex-wrap:wrap}
#cockpit svg.cp-mini{width:18px;height:18px;flex:none}
#cockpit .cp-flow{pointer-events:none}
#cockpit .cp-flow circle{filter:drop-shadow(0 0 4px currentColor)}
@keyframes cp-arrive{
 from{opacity:1;transform:scale(.98)}
 to{opacity:0;transform:scale(1.19)}
}
#cockpit .cp-node[data-live="true"]>circle:not(.cp-arrival):not(.cp-face){filter:drop-shadow(0 0 5px var(--b))}
#cockpit .cp-arrival{opacity:0;pointer-events:none;stroke:var(--g);stroke-width:4;fill:none;animation:cp-arrive 1.15s ease-out 2}
@media(prefers-reduced-motion:reduce){
 #cockpit .cp-flow{display:none}
 #cockpit .cp-arrival{animation:cp-arrive 2.3s step-end 1}
}
@container (max-width:555px){
 #cockpit .map [data-cp="node:H"] .cp-wide,#cockpit .map .cp-route text{display:none}
 #cockpit .map .cp-small{display:block}
 #cockpit .map [data-cp="node:H"] .cp-tag text{font-size:16px;transform:translateY(2px)}
}
`;

export const controlLoopScript = String.raw`
 const {routes,label,legend,graph}=(()=>{
 const routes=${JSON.stringify(routes)};
 const label=k=>routes[k]?.[0]||'Quality report';
 const coords=${JSON.stringify(coords)};
 const legend='<span class="good">↑ Passed</span><span class="bad">↓ Failed</span><span><i></i>Faint arrows show past activity. Width shows total transitions.</span><span><i class="cp-back"></i>Send back</span><span><i class="cp-load"></i>Estimated task progress</span><span>Dotted means no estimate</span><span>Idle rings show utilization</span><span><i class="cp-fail"></i>Background shows failure rate</span><span>— Unmeasured or no denominator</span>';
 // Distinct wall time, not summed task time: simultaneous workers count once.
 function utilization(rows){
   if(!rows.length)return null;
   let cursor=data.fromMs,total=0;
   for(const row of [...rows].sort((a,b)=>a.start-b.start)){
     const end=Math.min(data.untilMs,row.end??data.untilMs);
     total+=Math.max(0,end-Math.max(cursor,row.start));
     cursor=Math.max(end,cursor);
   }
   return total/(data.untilMs-data.fromMs);
 }
 function percent(value){
   return value==null?'—':value>0&&value<.001?'<0.1%':(Math.round(value*1000)/10)+'%';
 }
 function routeSvg(edge,max){
   const {key,count,source}=edge;
   const [name,tint,d,x,y,tilt=0]=routes[key];
   const relevant=!filter||data.transitions.some(t=>t.taskId===filter&&t.source===source);
   const desc=name+' '+(count==null?'—':'×'+count);
   const mediated=key==='request'||key==='answer';
   const c=count||mediated?tint:'m';
   const tip=names[edge.from]+(mediated?' → PdM → ':' → ')+names[edge.to]+' · '+desc+(edge.partial?' (partial data)':'');
   const dash=tint==='r'?'7 4':count==null?'3 5':'none';
   return '<g class="cp-route" role="button" tabindex="0" data-cp="edge:'+key+'" aria-label="'+esc(tip)+'" opacity="'+(relevant?mediated ? .85 : count ? .52 : .32 : .18)+'">'+
    '<title>'+esc(tip)+'</title><path d="'+d+'" stroke="transparent" stroke-width="18" fill="none"/>'+
    '<path class="cp-line" id="route-'+key+'" d="'+d+'" stroke="'+color(c)+'" stroke-width="'+(count?2+4*count/max:1.6)+'" stroke-dasharray="'+dash+'" fill="none" '+(mediated?'marker-mid="url(#cp-'+c+')" ':'')+'marker-end="url(#cp-'+c+')"/>'+
    (mediated?'<text x="'+(key==='request'?301:399)+'" y="207" font-size="14" fill="currentColor">'+(key==='request'?'Chat':'Instruction')+'</text>':'')+
    '<text class="'+(count||mediated?'':'cp-idle')+'" transform="translate('+x+','+y+') rotate('+tilt+')" font-size="13" font-weight="600" fill="'+color(c)+'">'+desc+'</text></g>';
 }
 function roleTime(ms){
   if(!Number.isFinite(ms)||ms<0)return '—';
   const s=Math.floor(ms/1000);
   return [Math.floor(s/3600),Math.floor(s/60)%60,s%60].map(n=>String(n).padStart(2,'0')).join(':');
 }
 function nodeSvg(id,x,y,arrivals,animate){
   const hub=id==='O', human=id==='H', pdm=id==='PdM', r=hub?86:62, c=color(colors[id]);
   const n=data.nodes.find(v=>v.id===id);
   const all=data.records.filter(v=>!v.outsideRole&&v.node===id), rows=all.filter(v=>v.end!==null);
   const tasks=data.tasks.filter(t=>t.place===id).sort((a,b)=>a.ringIndex-b.ringIndex);
   const live=!playing&&!human&&tasks.some(t=>(!filter||filter===t.id)&&
     !/AWAITING|QUEUED|PAUSED|BLOCKED|HELD|FAILED|DEPENDENCY_WAIT|READY_TO_PROMOTE/.test(t.state));
   const arrival=tasks.find(t=>arrivals.has(t.id));
   const task=tasks.find(t=>t.id===filter)||arrival||tasks[0];
   const durations=rows.map(r=>r.elapsedMs/1000).sort((a,b)=>a-b);
   const sum=k=>rows.reduce((a,r)=>a+(r[k]||0),0);
   const load=utilization(all);
   const title=hub?'Orchestrator':(id.length===1?id+'  ':'')+names[id];
   const passed=Number(n?.passed)||0, failed=Number(n?.failed)||0;
   const fail=human?'Pending '+tasks.length:'Failures '+(n?.failureRate==null?'-':percent(n.failureRate));
   const replies=pdm&&data.chatReplies!=null?'Replies '+(Number(data.chatReplies)||0)+'':'';
   const stats=human?(task&&data.roleTotalsMs==null?fail:'Decisions'):pdm?replies||'Consult':'<tspan fill="var(--g)">↑ '+passed+'</tspan> <tspan fill="var(--r)">↓ '+failed+'</tspan>';
   const grouped=tasks.length>1&&task.id!==filter;
   const taskTime=grouped?cumulativeTime(tasks):task?.duration;
   const roleTotal=!human&&data.roleTotalsMs!=null;
   const duration=roleTotal?roleTime(data.roleTotalsMs[id]):taskTime??'—';
   const showTime=data.roleTotalsMs!=null?roleTotal:!!task;
   const summary=title+' · '+(pdm?'User conversations and orchestrator instructions':human?fail:'↑ Passed '+passed+' ↓ Failed '+failed+' · '+fail+' · Utilization '+percent(load))+
     (replies?' · '+replies+' (including errors and interruptions)':'')+
     (roleTotal?' · Role total '+duration+' (all time) · Running '+(Number(n?.running)||0)+'':'')+
     (task?' · '+(grouped?tasks.length+'':task.id)+' Total '+taskTime:'');
   const tip=rows.length?'Average in period '+fmt(sum('elapsedMs')/1000/rows.length)+'s · P95 '+fmt(durations[Math.ceil(rows.length*.95)-1])+'s · '+fmt(sum('input')+sum('output'))+' tokens · '+(data.usdToJpy?'$'+fmt(sum('costJpy')/data.usdToJpy):'Exchange rate unavailable'):'No completed stages';
   const compact=tasks.length>2&&!hub;
   const nameY=human?(task?(compact?-19:-22):-15):hub?(task?-41:-31):task?(compact?-26:-29):-23;
   const line=hub?23:compact?15:task?17:19;
   const tagWidth=human?(compact?72:88):hub?106:compact?60:74;
   const tagY=human?(compact?33:37):hub?53:compact?35:40;
   const taskName=task?Array.from(shortName(task.id)):[];
   const room=tagWidth-(tasks.length>1?24:0)-6;
   const limit=Math.max(2,Math.floor(room/(taskName.some(ch=>ch.charCodeAt(0)>255)?12:8)));
   const tag=(taskName.length>limit?taskName.slice(0,limit-1).join('')+'…':taskName.join(''))+(tasks.length>1?' +'+(tasks.length-1):'');
   return '<g class="cp-node" data-live="'+(live?'true':'false')+'" role="button" tabindex="0" data-cp="node:'+id+'" transform="translate('+x+','+y+')" aria-label="'+esc(summary)+'">'+
    '<title>'+esc(summary+(human||pdm?'':'\n'+tip))+'</title>'+
    (arrival?'<circle class="cp-arrival" r="'+(r+9)+'"/>':'')+
    '<circle r="'+(task?r+7:r)+'" fill="var(--tm-bg)"/>'+
    (hub?'<circle r="'+r+'" fill="url(#cp-hub)"/>':'')+
    '<circle class="cp-face'+(task?' cp-busy':'')+'" r="'+r+'" fill="var(--r)" fill-opacity="'+((n?.failureRate||0)*.43)+'" stroke="'+c+'" stroke-opacity="'+(task ? .18 : hub ? 1 : .68)+'" stroke-width="1.5"/>'+
    (human||task||pdm?'':'<circle r="'+(r+5)+'" fill="none" stroke="var(--tm-border)" stroke-width="3"/>'+
     (load?'<circle r="'+(r+5)+'" fill="none" stroke="'+c+'" stroke-width="2" pathLength="1" stroke-dasharray="'+load+' 1" transform="rotate(-90)"/>':''))+
    '<g class="cp-wide">'+
     '<text y="'+nameY+'" fill="'+c+'" font-size="'+(hub?18:compact?11:task&&!human?12:13)+'" font-weight="700">'+title+'</text>'+
     '<text y="'+(nameY+(human?(task?19:23):line))+'" font-size="'+(compact?12:14)+'" font-weight="600" fill="currentColor">'+stats+'</text>'+
     (human?'<text y="'+(nameY+(task?36:43))+'" font-size="'+(compact?12:13)+'" fill="'+(showTime?'currentColor':'var(--m)')+'">'+(showTime?'Total '+duration:fail)+'</text>':
       '<text y="'+(nameY+2*line)+'" font-size="'+(compact?12:13)+'" fill="currentColor">Total '+duration+'</text>'+
       '<text y="'+(nameY+3*line)+'" font-size="'+(compact?12:13)+'" fill="'+(failed?'var(--r)':'var(--m)')+'">'+(pdm?'Replies & AI':esc(fail))+'</text>')+'</g>'+
    (human?'<text class="cp-small" y="'+(showTime?-9:9)+'" font-size="'+(showTime?21:26)+'" font-weight="700" fill="'+c+'">Human</text>':'')+
    (human&&showTime?'<text class="cp-small" y="13" font-size="17" fill="currentColor">'+duration+'</text>':'')+
    (task?'<g class="cp-tag" color="'+color(task.tint)+'" role="button" tabindex="0" data-cp="task:'+esc(task.id)+'" aria-label="'+esc(task.progressTitle)+'" aria-pressed="'+(task.id===filter)+'" transform="translate(0,'+tagY+')">'+
     '<title>'+esc(task.progressTitle+' ↑ Passed '+task.passed+' ↓ Failed '+task.failed)+'</title><rect x="'+(-tagWidth/2)+'" y="-9" width="'+tagWidth+'" height="18" rx="9" stroke="currentColor" fill="'+(task.id===filter?'currentColor':'var(--p)')+'"/>'+
     '<text y="4" font-size="12" fill="'+(task.id===filter?'var(--tm-bg)':'currentColor')+'">'+esc(tag)+'</text></g>':'')+
    (task?progressRings(tasks,task,r,animate):'')+'</g>';
 }
 function graph(arrivals,animate){
   const edges=data.edges.filter(e=>Object.hasOwn(routes,e.key));
   const max=Math.max(1,...edges.map(e=>e.count||0));
   const points=data.records.some(r=>r.node==='E')?{...coords,E:[58,58]}:coords;
   const markers=['b','g','r','y','m'].map(c=>'<marker id="cp-'+c+'" markerUnits="userSpaceOnUse" markerWidth="14" markerHeight="16" refX="9" refY="8" orient="auto"><path d="M0 0L14 8L0 16Z" fill="'+color(c)+'"/></marker>').join('');
   return '<svg aria-label="Control loop" viewBox="-18 -193 862 984" text-anchor="middle"><defs>'+markers+
    '<radialGradient id="cp-hub"><stop stop-color="var(--b)" stop-opacity=".26"/><stop offset="1" stop-color="var(--b)" stop-opacity=".05"/></radialGradient></defs>'+
    '<g transform="translate(350,350)" fill="none" stroke="var(--m)" opacity=".24" aria-hidden="true">'+
    '<circle r="260"/><circle r="243" pathLength="120" stroke-dasharray=".1 .9" stroke-width="7"/><circle r="108" stroke-dasharray="2 6"/></g>'+
    '<g transform="translate(${local.center},${local.center})" fill="none" stroke="var(--g)" stroke-opacity=".38" aria-hidden="true">'+
    '<circle r="${local.radius}" fill="var(--g)" fill-opacity=".045"/><circle r="${local.radius-16}" stroke-dasharray="1 8" stroke-width="4"/></g>'+
    edges.map(e=>routeSvg(e,max)).join('')+
    Object.entries(points).map(([id,[x,y]])=>nodeSvg(id,x,y,arrivals,animate)).join('')+'</svg>';
 }
 return {routes,label,legend,graph};
 })();
`;
