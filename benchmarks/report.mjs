import { readFileSync, writeFileSync } from 'node:fs';
import assert from 'node:assert/strict';

const read = name => JSON.parse(readFileSync(new URL('./data/' + name + '.json', import.meta.url)));
const sum = (rows, f) => rows.reduce((v, r) => v + f(r), 0);
const pct = (a,b) => ((b/a-1)*100).toFixed(1)+'%';
const focus = read('focus');
assert.deepEqual(focus.rows.map(r=>r.id).sort(), ['coreA','coreB','seA','seB']);
const contexts = ['A','B'].map(id=>{
  const rows = focus.rows.filter(r=>r.id.endsWith(id));
  for(const r of rows) {
    assert.equal(r.failed,0);
    assert.equal(r.regression.pass,201);
    assert.equal(r.review,true);
  }
  return {condition:id==='A'?'Standard':'Focus', input:sum(rows,r=>r.input),
    total:sum(rows,r=>r.total+r.reviewTotal), ms:sum(rows,r=>r.ms)};
});
const series = [1,2,3].map(i=>{
  const {model,runs,swaps}=read('water-'+i);
  assert.deepEqual(runs.map(r=>r.id).sort(),['1A','1B','1C','2A','2B','2C','3A','3B','3C']);
  assert.equal(new Set(swaps.map(s=>s.P+s.D)).size,6);
  for(const s of swaps){
    assert.ok(s.pass && s.P!==s.D && s.checks===47 && s.seeds['1001'] && s.seeds['2026']);
  }
  for(const r of runs){
    assert.equal(r.totalTokens,sum(r.phases,p=>p.tokens));
    assert.equal(r.totalTokens,r.totalInputTokens+r.outputTokens);
    assert.deepEqual(r.terrain,[true,true]);
    assert.equal(r.score,47);
    assert.equal(r.regression.passed,38);
    assert.equal(r.regression.total,39);
    assert.deepEqual(r.regression.failed,['HydrologicGridOps_RouteWaterBalancedDischarge_ConservesInlandMassAcrossClosedAndLosingReaches']);
  }
  const groups=['A','B','C'].map(id=>{
    const selected=runs.filter(r=>r.id.endsWith(id));
    const initial=sum(selected,r=>sum(r.phases.slice(0,id==='A'?1:2),p=>p.tokens));
    const total=sum(selected,r=>r.totalTokens);
    return {id,firstPass:selected.filter(r=>r.first).length,initial,retry:total-initial,total,
      seconds:sum(selected,r=>r.elapsedMs)/3000};
  });
  return {model,groups,delta:pct(groups[1].total,groups[2].total)};
});
const lines=['# Recorded measurements','',
  'Generated with `npm run benchmarks`. Negative changes mean lower usage.','',
  '## Context selection · two tasks combined','',
  '| Input mode | Generation input | Generation and review | Generation seconds |',
  '|---|---:|---:|---:|',...contexts.map(c=>[c.condition,c.input,c.total,c.ms/1000].join(' | ')),
  '', 'Input change '+pct(contexts[0].input,contexts[1].input)+', including output and review '+pct(contexts[0].total,contexts[1].total)+'.',
  '', '## Water routing · three runs per condition','',
  '| Series | Condition | First pass | Initial tokens | Retry | Total | Mean seconds | C vs B |',
  '|---|---|---:|---:|---:|---:|---:|---:|'];
series.forEach((s,i)=>s.groups.forEach(g=>lines.push([i+1,g.id,g.firstPass+'/3',g.initial,g.retry,g.total,g.seconds.toFixed(1),g.id==='C'?s.delta:'—'].join(' | '))));
const low = id=>sum(series.slice(1),s=>s.groups[id].total);
lines.push('', 'Pooled Low series (2 and 3), C vs B: '+pct(low(1),low(2))+'.',
 '', '27/27 final candidates passed 47 local checks and both terrain fixtures. 0/27 passed all 39 regression checks. 18/18 cross-run pairings passed local and terrain checks only.','');
const text=lines.join('\n');
if (process.argv.includes('--check')) assert.equal(readFileSync(new URL('RESULTS.md',import.meta.url),'utf8').replaceAll('\r\n','\n'), text);
else writeFileSync(new URL('RESULTS.md',import.meta.url),text);
console.log(text);
import { chart } from './chart.mjs';
const svg = new URL('comparison.svg',import.meta.url);
if (process.argv.includes('--check')) assert.equal(readFileSync(svg,'utf8').replaceAll('\r\n','\n'),chart(series));
else writeFileSync(svg,chart(series));
