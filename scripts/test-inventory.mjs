/** Local, advisory inventory. Never disables a check. Run after npm run build. */
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildReverseImportGraph } from './run-tests.mjs';


export function inventory(root, unit, integration, scanTestMirrorPatterns) {
  if (!unit.headCommit || !unit.dirtyDigest || unit.headCommit !== integration.headCommit ||
      unit.dirtyDigest !== integration.dirtyDigest) throw Error('Profiles must describe the same checkout');
  const {allTests} = buildReverseImportGraph(root);
  const remaining = new Set(allTests);
  const cases = [];
  const suites = [];
  for (const [layer,p] of Object.entries({unit,integration})) {
    if (p.layer && p.layer !== layer) throw Error('Mismatched test layer');
    const byFile = new Map();
    for (const t of p.testOutcomes) {
      if ((t.headCommit && t.headCommit !== p.headCommit) || (t.dirtyDigest && t.dirtyDigest !== p.dirtyDigest))
        throw Error('Inconsistent outcome revision: '+t.file);
      if (!byFile.has(t.file)) byFile.set(t.file, []);
      byFile.get(t.file).push(t);
    }
    for (const file of p.files) {
      if (!remaining.delete(file.file)) throw Error('Unknown or duplicate file: '+file.file);
      const rows = byFile.get(file.file) ?? [];
      if (rows.length !== file.tests) throw Error('Incomplete outcomes: '+file.file);
      byFile.delete(file.file);
      const mirrors = scanTestMirrorPatterns(file.file,fs.readFileSync(path.join(root,file.file),'utf8'))
        .map(({line,kind})=>({line,kind}));
      suites.push({file:file.file,layer,ms:file.durationMs,tests:rows.length,mirrors});
      for (const t of rows) {
        // A semantic keyword may describe a protocol test. Require human inspection before migration.
        const review = /qualitative|readability|aesthetic|naturalness|美し|読みやす|見やす|自然さ|visual fidelity|usability|look and feel/i.test(t.name);
        cases.push({layer,file:t.file,name:t.name,status:t.status,ms:t.durationMs,
          responsibility:review ? 'inspect qualitative claim' : 'executable (not individually reviewed)'});
      }
    }
    if (byFile.size) throw Error('Unmatched outcomes');
  }
  const profiles = [unit,integration];
  return {headCommit:unit.headCommit,dirtyDigest:unit.dirtyDigest,
    layers:profiles.map(p=>({reason:p.reason,wallMs:p.wallDurationMs,files:p.files.length,cases:p.testOutcomes.length})),
    summary:{files:suites.length,unmeasured:remaining.size,cases:cases.length,
      passed:cases.filter(c=>c.status==='passed').length,
      notRun:cases.filter(c=>!['passed','failed'].includes(c.status)).length,
      failed:cases.filter(c=>c.status==='failed').length,
      possibleQualitative:cases.filter(c=>c.responsibility.startsWith('inspect')).length,
      mirrorSignals:suites.reduce((n,s)=>n+s.mirrors.length,0)},
    unmeasured:[...remaining], suites:suites.sort((a,b)=>b.ms-a.ms),cases};
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { scanTestMirrorPatterns } = await import('../dist/verification/evidence/test-hygiene.js');
  if (process.argv.includes('--help')) {
    console.log('node scripts/test-inventory.mjs [unit.json integration.json]\nRun both test layers first. Each row records a measured test. Mirror flags use the current source and require manual inspection. No quality gate is changed.');
    process.exit(0);
  }
  const load = f => JSON.parse(fs.readFileSync(f,'utf8').replace(/^\uFEFF/,''));
  const [, ,unit='.crucible-runtime/test-profile.unit.json',integration='.crucible-runtime/test-profile.integration.json'] = process.argv;
  const report = inventory(process.cwd(),load(unit),load(integration),scanTestMirrorPatterns);
  const sourceHead = execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8',windowsHide:true}).trim();
  // Runtime outcomes are historical. Mirror signals always concern the checkout being inspected.
  console.log(JSON.stringify({sourceHead, ...report},null,2));
}
