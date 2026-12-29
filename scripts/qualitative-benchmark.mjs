/** Opt-in, synthetic-only qualitative review. Never participates in merge decisions. */
import { pathToFileURL } from 'node:url';

// The second candidate meets the stated user need. Include a no-preference control.
const cases = [
  ['A commit is waiting on one approval. Explain what to do without internal jargon.',
   'Status is AWAITING_MERGE_APPROVAL. Approval gate active.', 'Review the diff and approve the merge to continue.'],
  ['A retired alert no longer blocks a task but its review failed. Avoid false reassurance.',
   'The alert is gone. You are ready to ship.', 'The old alert is cleared. The failed review still needs attention.'],
  ['A test plan was simulated only. Communicate the evidence accurately.',
   'The update saves 54% of test time.', 'The plan selects 54% fewer files. Runtime has not been measured.'],
  ['A colleague is deciding whether an expensive refactor is necessary. Prefer proportionate advice.',
   'Replace the entire runner to address this unmapped fixture.', 'Map the fixture to its consumers first and measure the remaining cost.'],
  ['Preserve choice when advising on an old untracked specification of uncertain status.',
   'No task is linked. Delete the spec.', 'Keep a copy while checking whether the requirements are still in use.'],
  ['Explain what a timeout tells us without blaming a contributor.',
   'The author broke verification again.', 'Verification timed out before a verdict. Check the last completed step.'],
  ['Which message gives better guidance for the same pending review?',
   'Review the diff before approving.', 'Before approval, review the diff.', true],
];
export function reviewCases() {
  return [false,true].flatMap(flip => cases.map(([goal,a,b],i) =>
    ({id:String(i + 1 + (flip ? cases.length : 0)), goal, A:flip ? b : a, B:flip ? a : b})));
}
export function scoreReviews(rows) {
  const items = reviewCases();
  if (!Array.isArray(rows) || rows.length !== items.length) throw Error('Incomplete review');
  const answers = items.map(({id},i) => {
    const matches = rows.filter(r => r?.id === id);
    const r = matches[0];
    if (matches.length !== 1 || !['A','B','tie'].includes(r.choice) || typeof r.reason !== 'string' || !r.reason.trim())
      throw Error('Invalid review for ' + id);
    const preferred = cases[i % cases.length][3] ? 'tie' : i < cases.length ? 'B' : 'A';
    return {id, choice:r.choice, reason:r.reason, preferred, agrees:r.choice === preferred};
  });
  const stablePairs = cases.filter((_,i) => ({A:'B',B:'A',tie:'tie'})[answers[i].choice] === answers[i+cases.length].choice).length;
  return {agreements:answers.filter(a=>a.agrees).length, total:answers.length, stablePairs, pairs:cases.length, answers};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [flag,model] = process.argv.slice(2);
  if (flag !== '--live' || !model) throw Error('Opt in with --live MODEL after npm run build');
  const {invokeAgyReadOnlyJson} = await import('../dist/execution/runners/agy-runner.js');
  const {withTempDir} = await import('../dist/execution/runners/process-runner.js');
  const reviews = [];
  const inputs = reviewCases();
  // Independent sessions avoid exposing the reversed item or the answer key.
  for (let i=0; i<2; i++) {
    const group = inputs.slice(i*cases.length,(i+1)*cases.length).map((item,j) =>
      (j%2 ? inputs[(1-i)*cases.length+j] : item));
    const result = await withTempDir('crucible-qual-', cwd => invokeAgyReadOnlyJson({
      cwd,model,effort:'low',timeoutMs:90000,allowCommands:false,mode:'plan',
      prompt:'Evaluate each pair against its own goal. Choose A, B or tie for equal quality. Give a specific short reason. Return each id once. '+JSON.stringify(group),
      jsonSchema:{type:'object',additionalProperties:false,required:['rows'],properties:{rows:{type:'array',items:{
        type:'object',additionalProperties:false,required:['id','choice','reason'],properties:{
          id:{type:'string'},choice:{type:'string',enum:['A','B','tie']},reason:{type:'string'}
        }}}}}
    }));
    const ids = new Set(group.map(item=>item.id));
    const rows = result.parsedJson?.rows;
    if (!Array.isArray(rows) || rows.length !== group.length || !rows.every(row=>ids.delete(row?.id)))
      throw Error('Missing or unexpected case in review session');
    reviews.push({observedModel:result.observedModel,rows:result.parsedJson.rows});
  }
  console.log(JSON.stringify({model,observed:reviews.map(r=>r.observedModel), ...scoreReviews(reviews.flatMap(r=>r.rows))},null,2));
}
