// Minimal illustration of the dependency bug, independent of the original simulator.
import assert from 'node:assert/strict';

const edges = [[135,134,0.0003918502],[138,137,0.0083395102]];
const supply = edges.reduce((sum,[,,flow])=>sum+flow,0);
function route(order) {
  const pending = new Map(edges.map(([source,,flow])=>[source,flow]));
  let delivered=0;
  for (const id of order) {
    const flow=pending.get(id)??0;
    pending.delete(id);
    const edge=edges.find(([from])=>from===id);
    if(edge) pending.set(edge[1],(pending.get(edge[1])??0)+flow);
    else delivered+=flow;
  }
  return {delivered,unrouted:supply-delivered};
}
const byIndex = route([134,135,137,138]);
const byDependency = route([135,134,138,137]);
assert.ok(Math.abs(byIndex.unrouted-0.0087313604)<1e-12);
assert.equal(byDependency.unrouted,0);
console.table({byIndex,byDependency});
