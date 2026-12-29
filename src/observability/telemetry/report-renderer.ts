import { resolveEffectiveTrialDisposition } from '../../verification/blind/blind-decision.js';
import type { BlindConsensusRecord, EvaluatorTrialResult, SeverityLevel, TrialRecord } from '../../types.js';

const escCell = (v: string): string => v.replace(/[\r\n]+/g, ' ').replace(/\|/g, '\\|').trim();

function renderConsensusSection(c: BlindConsensusRecord): string[] {
  const out: string[] = ['', '## Multi-Model Consensus Review'];
  if (c.status === 'FALLBACK_ERROR') {
    out.push('', `> **CONSENSUS_FALLBACK:** ${escCell(c.fallbackReason ?? 'Consensus evaluation failed; fell back conservatively to Round 1 verdict.')}`);
  }
  const issueById = new Map(c.issues.map((i) => [i.issueId, i]));
  if (c.outcomes.length > 0) {
    out.push('', '### Final Issue Disposition', '', '| Issue | Kind | Source | File | Decision | Blocking | Votes | Summary |', '| :--- | :--- | :--- | :--- | :--- | :---: | :--- | :--- |');
    for (const o of c.outcomes) {
      const issue = issueById.get(o.issueId);
      const votes = `${o.upholdCount}U/${o.downgradeCount}D/${o.rejectCount}R${o.tieBrokenBy ? ` (${o.tieBrokenBy})` : ''}`;
      out.push(`| \`${o.issueId}\` | \`${issue?.kind ?? '-'}\` | \`${issue?.sourceEvaluatorId ?? '-'}\` | \`${escCell(issue?.filePath ?? '-')}\` | **${o.finalDecision}** | ${o.blocking ? 'YES' : 'NO'} | ${votes} | ${escCell(issue?.summary ?? '-')} |`);
    }
  }
  if (c.rounds.length > 0) {
    out.push('', '### Round-by-Round Vote Progression', '', '| Round | Evaluator | Status | Issue | Decision | Rationale |', '| :---: | :--- | :--- | :--- | :--- | :--- |');
    for (const r of c.rounds) {
      for (const b of r.ballots) {
        const evalCell = `${escCell(b.label)} (\`${b.evaluatorId}\`)${b.carriedForwardFromRound ? ` (carried R${b.carriedForwardFromRound})` : ''}`;
        if (b.votes.length === 0) {
          out.push(`| ${r.round} | ${evalCell} | \`${b.status}\` | - | - | ${escCell(b.errorMessage ?? b.quotaReason ?? b.summary ?? '-')} |`);
          continue;
        }
        for (const v of b.votes) {
          out.push(`| ${r.round} | ${evalCell} | \`${b.status}\` | \`${v.issueId}\` | **${v.decision}** | ${escCell(v.rationale)} |`);
        }
      }
    }
  }
  return out;
}

function formatBlackboxSummary(ev: EvaluatorTrialResult): string {
  if (!ev.blackbox) return '-';
  const out = ev.blackbox.outcome;
  return out.compiled ? `${out.passedTests} passed / ${out.failedTests} failed` : 'compile-error';
}

/** Renders a concise human-readable Markdown report for a 3-model blind trial. */
export function renderTrialMarkdown(trial: TrialRecord, minBlockingSeverity: SeverityLevel = 4): string {
  const disposition = resolveEffectiveTrialDisposition(trial, minBlockingSeverity);
  const lines: string[] = [
    `# Crucible Blind Trial: ${trial.slug}`, '',
    `- **Specification:** ${trial.chatReview ? "Combined chat scope" : `\`${trial.specPath}\``} | **Mode:** \`${trial.mode}\`${trial.quickOnly ? ' (triage)' : ''}${trial.zeroContext ? ' (zero-context free review)' : ''} | **Round:** ${trial.roundCount ?? 1}`,
    `- **Base -> Candidate:** \`${trial.baseCommitSha}\` -> \`${trial.candidateCommitSha}\``,
    `- **Merged Commit:** ${trial.mergedCommitSha ? `\`${trial.mergedCommitSha}\`` : '_not merged_'}`,
    `- **Deterministic Gate:** ${trial.deterministicPassed ? 'PASS' : 'FAIL'} | **Recommendation:** **${trial.overallRecommendation}** | **Can Accept:** ${trial.canMerge ? 'YES' : 'NO'}`,
    ...(trial.consensus ? [`- **Consensus:** \`${trial.consensus.status}\`${trial.consensus.roundsExecuted > 0 ? ` | **Rounds:** ${trial.consensus.roundsExecuted}/${trial.consensus.maxRounds} | **Upheld Blocking:** ${trial.consensus.outcomes.filter((o) => o.blocking).length}/${trial.consensus.issues.length}` : ''}`] : []),
    `- **Updated:** ${trial.updatedAt}`,
  ];
  if (trial.noChange) {
    lines.push('', '## NO_CHANGE_NEEDED', '', ...trial.noChange.rationale.split(/\r?\n/).map(line => '> ' + line),
      '', ...trial.noChange.files.map(file => '- `' + file + '`'));
  }
  if (trial.visualReview) {
    const v = trial.visualReview;
    if (v.baseCapture) lines.push('', `- **Base capture:** \`${v.baseCapture.sha}\` · \`${v.baseCapture.artifactDir}\``);
    lines.push('', `- **Candidate capture:** \`${v.presetId}\` at \`${v.candidateSha}\` · \`${v.artifactDir}\``);
    v.pairs.forEach((p, i) => lines.push(`  - View ${i + 1} · \`${p.output}\` · target \`${p.targetHash.slice(0, 12)}\` · candidate \`${p.candidateHash.slice(0, 12)}\``));
  } else if (trial.visualAttachmentIds?.length) {
    lines.push('', '> **Reference images only.** Candidate rendering was not verified. Approval applies to the code review.');
  }
  if (trial.visualEvaluationStatus === 'unavailable') {
    lines.push('', `> **VISUAL_EVALUATION_UNAVAILABLE:** ${escCell(trial.visualEvaluationReason ?? 'Visual evaluation backend cannot process image inputs for bound WorkOrder attachments.')}`);
  }
  if (!trial.canMerge && disposition.unevaluableReasons.length > 0) {
    lines.push('', `> **EVALUATION_INCOMPLETE:** Cannot accept due to unevaluable condition(s): \`${disposition.unevaluableReasons.join(', ')}\` (effective blocking issues: ${disposition.blockingCount}).`);
  }
  if (trial.postMergeRegression) lines.push('', '> **WARNING — POST_ACCEPT_REGRESSION_FOUND:** A deferred evaluator completed post-merge and found blocking issues. Open a fix or discard follow-up.');
  if (trial.chatGateFailure) {
    lines.push('', '## Verification stopped before evaluation', '', ...trial.chatGateFailure.split('\n').map(line => '    ' + line));
    if (trial.chatReview && trial.chatGateFailure.includes('other-task-spec')) {
      lines.push('', `Preview legacy WorkOrder cleanup with \`crucible chat-wt migrate-specs ${trial.chatReview.sessionId}\`.`);
    }
  }
  if (!trial.chatGateFailure && (trial.roundCount ?? 1) >= 3 && !trial.canMerge) lines.push('', `> **WARNING — BLIND_LOOP_CIRCUIT_BREAKER:** Round ${trial.roundCount} without convergence. Consider \`crucible discard ${trial.slug} --reason "..."\` or splitting the specification instead of continuing iterative patches.`);
  if (trial.bundleTruncated) lines.push('', `> **WARNING — AUDIT_BUNDLE_TRUNCATED:** Audit bundle exceeded maxBundleBytes${trial.omittedFiles?.length ? ` (omitted ${trial.omittedFiles.length} file(s): ${trial.omittedFiles.slice(0, 5).join(', ')})` : ''}. Consider raising \`maxBundleBytes\` or tuning \`auditExcludeGlobs\`.`);
  if (trial.pendingEvaluators.length > 0) lines.push('', `> **DEFERRED_QUOTA:** Pending quota-exempt evaluators: \`${trial.pendingEvaluators.join(', ')}\`. Run \`npm run crucible -- reverify ${trial.slug}\` later.`);

  lines.push('', '## Parallax Panel Matrix', '', '| Evaluator | Model | Status | Recommendation | Integrity | Black-Box Tests |', '| :--- | :--- | :--- | :--- | :---: | :--- |');
  for (const ev of trial.evaluatorResults) {
    const baseModel = ev.observedModel ?? (ev.effort === 'default' ? ev.model : `${ev.model}/${ev.effort}`);
    const modelLabel = ev.fallbackFrom ? `${baseModel} (fallback from ${ev.fallbackFrom})` : baseModel;
    lines.push(`| ${ev.label} (\`${ev.evaluatorId}\`) | \`${modelLabel}\` | \`${ev.status}\` | **${ev.audit?.recommendation ?? '-'}** | ${ev.audit ? `${ev.audit.conceptualIntegrityScore}/10` : '-'} | ${formatBlackboxSummary(ev)} |`);
  }
  if (trial.consensus && trial.consensus.issues.length > 0 && trial.consensus.status !== 'SKIPPED_DISABLED' && trial.consensus.status !== 'SKIPPED_INSUFFICIENT_EVALUATORS') {
    lines.push(...renderConsensusSection(trial.consensus));
  } else if (trial.consensus?.status === 'FALLBACK_ERROR') {
    lines.push(...renderConsensusSection(trial.consensus));
  }

  for (const ev of trial.evaluatorResults) {
    lines.push('', `## Evaluator: ${ev.label} (\`${ev.evaluatorId}\`)`);
    if (ev.fallbackFrom) lines.push(`- **Fallback:** \`${ev.fallbackFrom}\` quota exhausted -> ran \`${ev.observedModel ?? ev.model}\` (${ev.fallbackReason ?? 'rate limit'})`);
    if (ev.status === 'DEFERRED_QUOTA') { lines.push(`- **Status:** \`DEFERRED_QUOTA\` — ${ev.quotaReason ?? 'Usage limit reached.'}`); continue; }
    if (ev.status === 'UNAVAILABLE') { lines.push(`- **Status:** \`UNAVAILABLE\` — ${ev.visualEvaluationReason ?? ev.errorMessage ?? 'Visual evaluation unavailable on this backend.'}`); continue; }
    if (ev.status === 'ERROR') { lines.push(`- **Status:** \`ERROR\` — ${ev.errorMessage ?? 'Unknown failure.'}`); continue; }
    if (ev.blackbox) {
      const out = ev.blackbox.outcome;
      lines.push('', '### Black-Box Adversarial Tests', `- **Compiled:** ${out.compiled ? 'yes' : 'no'} | **Passed:** ${out.passedTests} | **Failed:** ${out.failedTests}`, `- **Targeted Risks:** ${ev.blackbox.generated.targetedRisks.join('; ') || 'none'}`);
      if (out.failureSummary) lines.push('', '```text', out.failureSummary, '```');
    }
    if (ev.audit) {
      for (const c of ev.audit.visualComparisons ?? []) {
        lines.push(`- **View ${c.view} · ${c.verdict}** — ${escCell(c.observation)}`);
      }
      const actionableCount = ev.audit.findings.filter((f) => f.severity >= minBlockingSeverity).length;
      const advisoryLabel = minBlockingSeverity > 1 ? ` | **Advisory (L1-L${minBlockingSeverity - 1}):** ${ev.audit.findings.length - actionableCount}` : '';
      const postConsensusSuffix = disposition.consensusApplied
        ? ` | **Post-Consensus Blocking:** ${disposition.perEvaluatorBlockingCount[ev.evaluatorId] ?? 0}`
        : '';
      lines.push('', '### Clean-Room Conceptual Audit', `- **Recommendation:** **${ev.audit.recommendation}** (${ev.audit.conceptualIntegrityScore}/10) | **Actionable (${minBlockingSeverity === 5 ? 'L5' : `L${minBlockingSeverity}-L5`}):** ${actionableCount}${advisoryLabel}${postConsensusSuffix}`, `- **Summary:** ${ev.audit.summary}`);
      if (ev.audit.discardRationale) lines.push(`- **Discard Rationale:** ${ev.audit.discardRationale}`);
      if (ev.audit.findings.length === 0) lines.push('- **Findings:** None.');
      else {
        lines.push('', '| ID | Level | Category | File | Summary | Action |', '| :--- | :---: | :--- | :--- | :--- | :--- |');
        for (const f of ev.audit.findings) lines.push(`| \`${f.id}\` | L${f.severity} | \`${f.category}\` | \`${f.filePath}\` | ${f.summary.replace(/\|/g, '\\|')} | ${f.action.replace(/\|/g, '\\|')} |`);
      }
    }
  }
  return `${lines.join('\n')}\n`;
}
