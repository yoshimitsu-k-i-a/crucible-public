export const capacityHtml = `
<div class="capacity">
  <strong>AI input budget</strong>
  <div id="usage" role="status" aria-live="polite">Calculating…</div>
  <progress id="meter" aria-label="Input size including history"></progress>
  <div id="advice"></div>
  <details id="breakdown" hidden><summary>Size breakdown</summary><div id="parts"></div></details>
  <small id="reviewSize"></small>
</div>`;

// All paths, CLI errors and measurements are rendered as text.
export const capacityScript = String.raw`
const assist=document.getElementById('assist'), instruction=document.getElementById('instruction');
const selection=()=>targets.map(row=>{
 const role=row.querySelector('select').value;
 return role==='skip'?null:[role,row.querySelector('input').value.trim()];
});
let revision, sending=false;
if(assist){
 const usage=document.getElementById('usage'), meter=document.getElementById('meter');
 const advice=document.getElementById('advice'), parts=document.getElementById('parts');
 const breakdown=document.getElementById('breakdown'), review=document.getElementById('reviewSize');
 const format=n=>n.toLocaleString('ja-JP');
 const bytes=n=>format(n)+' B';
 const add=(name,n)=>{
   const row=document.createElement('div'), label=document.createElement('span'), value=document.createElement('span');
   label.textContent=name;value.textContent=bytes(n);row.append(label,value);parts.append(row);
 };
 let timer,sequence=0;
 function schedule(){
   if(sending)return;
   clearTimeout(timer);
   const seq=++sequence;
   revision=undefined;assist.disabled=true;
   usage.textContent='Calculating…';meter.removeAttribute('value');meter.hidden=false;
   breakdown.hidden=true;advice.textContent='';review.textContent='';
   timer=setTimeout(()=>{
     if(!sending)host.postMessage({nonce:panelToken,action:'context-plan',sequence:seq,
       instruction:instruction.value,selection:selection()});
   },350);
 }
 window.addEventListener('message',event=>{
   const msg=event.data;
   if(sending||msg?.nonce!==panelToken||msg.action!=='capacity'||msg.sequence!==sequence)return;
   if(msg.error||!msg.capacity){
     meter.hidden=true;usage.textContent='Could not determine input size.';advice.textContent=msg.error||'Refresh to get the latest state.';
     return;
   }
   const c=msg.capacity, excess=c.requiredBytes-c.limit;
   revision=c.revision;
   meter.max=c.limit;meter.value=Math.min(c.totalBytes,c.limit);
   usage.textContent='Required '+bytes(c.requiredBytes)+' · With history '+format(c.totalBytes)+' / '+bytes(c.limit)+
     ' ('+(100*c.totalBytes/c.limit).toFixed(1)+'%)'+(excess>0?'':' · Remaining '+bytes(c.limit-c.totalBytes));
   assist.disabled=excess>0;
   if(excess>0){
     const largest=[...c.files].sort((a,b)=>b.bytes-a.bytes)[0];
     const tips=[bytes(excess)+' over the limit. History is already excluded.'];
     if(c.parts.files+c.parts.message+c.files.length<excess){
       tips.push('Narrowing files and instructions will not be enough. Check the size of the baseline documents and maintenance goal.');
     }else{
       tips.push(largest.path+' ('+bytes(largest.bytes)+') — Limit this file by function or line range.');
       if(c.files.length>1){
         const saving=largest.bytes+1;
         tips.push('If this file is unnecessary, choose Skip this time to save '+bytes(saving)+' of input.');
         if(saving<excess)tips.push('Reduce other inputs by '+bytes(excess-saving)+' more.');
       }
       if(c.parts.message>excess+2)tips.push('You can also shorten your request.');
     }
     advice.textContent=tips.join(' ');
   }
   parts.replaceChildren();
   for(const f of c.files)add(f.path+(f.ranges?.length?' ('+f.ranges.join(', ')+' lines)':''),f.bytes);
   add('ESSENTIAL and ontology',c.parts.baseline);add('Changed files',c.parts.changes);
   add('Maintenance goal',c.parts.purpose);add('Current request',c.parts.message);
   add('AI instructions, permissions and JSON structure',c.parts.overhead);
   add('History '+c.included+' / '+c.available,c.parts.history);
   breakdown.hidden=false;
   if(c.reviewMinimum!==undefined){
     const left=c.limit-c.reviewMinimum;
     review.textContent='Minimum input for independent review, including the full diff: '+bytes(c.reviewMinimum)+
       '. This will be recalculated with evidence after verification.'+(left<=0?' Narrowing edit targets will not be enough. Split the diff into independent tasks.':'');
   }
 });
 instruction.addEventListener('input',schedule);
 for(const row of targets){
   row.querySelector('input').addEventListener('input',schedule);
   row.querySelector('select').addEventListener('change',schedule);
 }
 schedule();
}
`;
