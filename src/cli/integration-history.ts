import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { assertSafeSlug, globToRegExp, loadConfig, normalizeWinPath, resolveProjectPaths } from '../config.js';
import { assertTrialAcceptableForMerge, RUNTIME_TRIALS_DIR } from '../execution/worktree/worktree.js';
import { assertSafeContainedSpecPath } from '../execution/worktree/worktree-paths.js';
import { evaluateIntegrationEligibilityInTx, recordIntegrationOutcomeInTx, settleObsoleteGovernanceRequestsInTx } from '../governance/protocol/protocol-ledger.js';
import { detectCandidateHistoricalGateFailures, getStatusGateReceipt } from '../governance/protocol/task-contract.js';
import { getStateDbPath, withStateDb, type StateDbHandle } from '../infrastructure/database/state-db.js';
import { removeTaskStatusMirror, writeFileAtomic } from '../infrastructure/database/state-snapshot.js';
import { statusPath } from '../infrastructure/database/task-status-reader.js';
import { resolveEffectiveTrialDisposition } from '../verification/blind/blind-decision.js';
import { renderTrialMarkdown } from '../observability/telemetry/report-renderer.js';

const fullSha = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['--no-optional-locks', '--no-replace-objects', '--literal-pathspecs', ...args],
    { cwd, windowsHide: true, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, stdio: ['ignore','pipe','pipe'] }).trimEnd();

function mainTip(root: string): string {
  const physical = fs.realpathSync.native;
  if (physical(git(root, 'rev-parse', '--show-toplevel')) !== physical(root) ||
      git(root, 'symbolic-ref', 'HEAD') !== 'refs/heads/main' ||
      !fs.lstatSync(path.join(root, '.git')).isDirectory() ||
      physical(git(root, 'rev-parse', '--absolute-git-dir')) !== physical(path.join(root, '.git'))) {
    throw Error('Integration history requires the primary checkout on main.');
  }
  const sha = git(root, 'rev-parse', '--verify', 'refs/heads/main^{commit}');
  if (!fullSha.test(sha)) throw Error('Cannot resolve main.');
  return sha;
}

function hasLedger(root: string): boolean {
  const file = getStateDbPath(root);
  for (const suffix of ['-wal', '-shm', '-journal']) assertSafeContainedSpecPath(root, file + suffix);
  return assertSafeContainedSpecPath(root, file) === 'ok';
}

interface Difference {
  slug: string;
  candidateHead: string | null;
  ledgerStatus: string;
  reason: 'integrated-candidate' | 'retired-candidate' | 'merge-not-in-history' | 'missing-merge-evidence';
}

/** Ancestry is evidence of integration, not permission to change lifecycle state. */
export function inspectIntegrationHistory(repoRoot: string): {mainHead: string; discrepancies: Difference[]} {
  const root = normalizeWinPath(repoRoot), mainHead = mainTip(root);
  const discrepancies: Difference[] = [];
  if (!hasLedger(root)) return {mainHead, discrepancies};
  // A single walk avoids a process launch per WorkOrder. Missing objects are not proof of a revert.
  const history = new Set(git(root, 'rev-list', mainHead).split('\n'));
  withStateDb(root, db => db.runInTransaction(() => {
    for (const wo of db.listWorkOrders({includeTerminal:true})) {
      const slug = wo.id;
      const trial = db.getTrialRecord(slug)?.trial;
      const approved = db.listProtocolMessages({kind:'review_result', status:'APPROVED', workOrderId:slug, limit:1})[0];
      const candidateHead = trial?.candidateCommitSha ?? approved?.headSha ?? null;
      const row = {slug, candidateHead, ledgerStatus:wo.status};
      if (wo.status === 'MERGED') {
        const merged = db.listProtocolMessages({kind:'integration_outcome', status:'MERGED', workOrderId:slug, limit:1})[0];
        const recorded = merged?.headSha ?? trial?.mergedCommitSha ?? candidateHead;
        if (!recorded || !history.has(recorded)) {
          discrepancies.push({...row, reason: recorded ? 'merge-not-in-history' : 'missing-merge-evidence'});
        }
      } else if (candidateHead && history.has(candidateHead) && candidateHead !== trial?.baseCommitSha) {
        discrepancies.push({...row, reason: wo.status === 'CANCELLED' ? 'retired-candidate' : 'integrated-candidate'});
      }
    }
  }), {readonly:true});
  return { mainHead, discrepancies };
}

function assertIdle(db: StateDbHandle, slug: string): void {
  if (db.listOrchestratorSessions({status:'RUNNING'}).some(s => s.slug === slug) ||
      db.listExecutionSpans({status:'RUNNING', workOrderId:slug}).length) throw Error('Work is still running.');
  for (const kind of ['human_decision_request','scope_escalation'] as const) {
    for (const request of db.listProtocolMessages({kind})) {
      if (request.status !== 'OPEN' && request.status !== 'REJECTED') continue;
      const body = JSON.parse(request.payloadJson) as {affectedWorkOrders?:unknown};
      const affected = body.affectedWorkOrders ?? [];
      if (!Array.isArray(affected) || request.workOrderId === slug || affected.includes(slug)) {
        throw Error('Resolve outstanding decisions before reconciliation.');
      }
    }
  }
}

// Locate the first mainline commit containing the candidate (including fast-forwards).
function landing(root: string, base: string, candidate: string, tip: string): string {
  if (!fullSha.test(base) || base === candidate || git(root, 'merge-base', base, candidate) !== base ||
      git(root, 'merge-base', candidate, tip) !== candidate) throw Error('Candidate is not proven integrated into main.');
  const chain = git(root, 'rev-list', '--first-parent', '--reverse', base + '..' + tip).split('\n');
  let low = 0, high = chain.length - 1;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (git(root, 'merge-base', candidate, chain[mid]!) === candidate) high = mid;
    else low = mid + 1;
  }
  return chain[low]!;
}

/** Explicit ledger-only repair. No Git write, branch change, worktree cleanup or synthetic approval. */
export function repairIntegrationHistory(repoRoot: string, slug: string, expectedHead: string) {
  const root = normalizeWinPath(repoRoot), id = assertSafeSlug(slug);
  if (!fullSha.test(expectedHead)) throw Error('Supply the full candidate SHA from the history diagnostic.');
  const tip = mainTip(root);
  if (!hasLedger(root)) throw Error('Missing runtime ledger.');
  const reportPath = path.join(root, RUNTIME_TRIALS_DIR, id + '.md');
  for (const file of [reportPath, statusPath(root,id),path.join(root,'crucible.config.json')]) assertSafeContainedSpecPath(root,file);
  const config = loadConfig(root);
  const {result, reportMd} = withStateDb(root, db => db.runInTransaction(() => {
    const wo = db.getWorkOrder(id), item = db.getOrchestratorItemBySlug(id);
    // Older CLI accepts removed the worktree before the queue could resolve its candidate.
    // Do not clear arbitrary blockers or reinterpret a failed review as a completed task.
    const row = db.getTrialRecord(id), trial = row?.trial;
    const historical = item?.sourceChatId === 'orchestrator-main' && item.stage === 'BLOCKED' && (
      (wo?.status === 'APPROVED' && item.blockedReason === 'WorkOrder "' + id + '" is not active (APPROVED).') ||
      (wo?.status === 'ACTIVE' && ['',trial?.mergedCommitSha?.slice(0,7)].some(observed =>
        item.blockedReason === 'Integration gate blocked: QualityVerdict headSha (' +
          expectedHead.slice(0,7) + ') does not match candidateSha (' + observed + ').')));
    if (!wo || !item || (!historical && (wo.status !== 'APPROVED' || item.blockedReason ||
        (item.stage !== 'MERGE_QUEUED' && item.stage !== 'MERGED'))) ||
        item.integrationBatchId || item.activeSessionId || (item.targetBranch && item.targetBranch !== 'main')) {
      throw Error('Requires an approved main task cleared for integration.');
    }
    settleObsoleteGovernanceRequestsInTx(db, id, new Date().toISOString());
    assertIdle(db,id);
    if (!row || !trial || trial.slug !== id || trial.candidateCommitSha !== expectedHead ||
        trial.baseRef !== 'main' || !trial.deterministicPassed || !trial.canMerge || trial.postMergeRegression ||
        trial.overallRecommendation !== 'APPROVE' || trial.pendingEvaluators.length || !trial.evaluatorResults.length ||
        trial.bundleTruncated || trial.blackboxDegraded || trial.noChange || trial.chatReview) {
      throw Error('Requires a complete passing trial for this exact candidate.');
    }
    assertTrialAcceptableForMerge(trial,config,id,resolveProjectPaths(root,config).trialsDir);
    const disposition = resolveEffectiveTrialDisposition(trial, config.minBlockingSeverity);
    if (!disposition.canMerge || disposition.overallRecommendation !== 'APPROVE') throw Error('Trial no longer passes.');
    const status = db.getTaskStatus(id);
    const failed = detectCandidateHistoricalGateFailures(status,expectedHead);
    if (status && (status.phase !== 'REVIEW_PASSED' || status.headSha !== expectedHead || !status.verifyPassed ||
        status.verifiedSha !== expectedHead || failed.e2eFailed || failed.semanticContractFailed)) throw Error('Stale or failed verification.');
    const mergedCommitSha = landing(root, trial.baseCommitSha, expectedHead, tip);
    if (trial.mergedCommitSha && trial.mergedCommitSha !== mergedCommitSha) throw Error('Conflicting trial merge record.');
    if (historical) {
      // Compare the accepted tree at the time it landed. Later independent edits to
      // those files must neither invalidate its history nor get attributed to it.
      if (row.mergedCommitSha !== mergedCommitSha || trial.mergedCommitSha !== mergedCommitSha ||
          git(root,'show','-s','--format=%P',mergedCommitSha) !== trial.baseCommitSha + ' ' + expectedHead ||
          git(root,'rev-parse',mergedCommitSha + '^{tree}') !== git(root,'rev-parse',expectedHead + '^{tree}') ||
          git(root,'show','-s','--format=%B',mergedCommitSha) !== [
            'crucible: accept ' + id, '', 'Crucible-Slug: ' + id, 'Crucible-Outcome: accepted',
            'Crucible-Candidate-Sha: ' + expectedHead, 'Crucible-Merged-Head: ' + expectedHead,
          ].join('\n')) throw Error('Missing exact historical Crucible acceptance.');
    }
    const changedFiles = git(root,'diff','--no-renames','--name-only','-z',trial.baseCommitSha,expectedHead,'--').split('\0').filter(Boolean);
    const grants = wo.physicalScopeGlobs.map(globToRegExp);
    if (!changedFiles.length || changedFiles.some(f=>!grants.some(g=>g.test(f))) ||
        (!historical && git(root,'diff','--name-only','-z',expectedHead,tip,'--', ...changedFiles))) {
      throw Error('Main differs from the approved candidate or its scope.');
    }
    const eligibility = evaluateIntegrationEligibilityInTx(db,root,{
      workOrderId:id, candidateSha:expectedHead, targetBranch:'main', changedFiles, minBlockingSeverity:config.minBlockingSeverity,
    },historical ? mergedCommitSha : undefined);
    if (!eligibility.eligible || eligibility.verdict?.headSha !== expectedHead) {
      throw Error('Failed integration checks: ' + eligibility.reasons.join('; '));
    }
    const receipt = getStatusGateReceipt(status);
    if (receipt && (receipt.candidateSha !== expectedHead ||
        JSON.parse(eligibility.verdict.payloadJson).receiptHash !== receipt.surfaceHash)) throw Error('Verification receipt mismatch.');
    const branch = git(root, 'for-each-ref', '--format=%(objectname)', 'refs/heads/crucible/' + id);
    if (branch && branch !== expectedHead) throw Error('Task branch has changed since review.');
    if (mainTip(root) !== tip) throw Error('Main changed during reconciliation.');
    const now = new Date().toISOString();
    const outcome = recordIntegrationOutcomeInTx(db,{
      workOrderId:id, outcome:'MERGED', mergedCommitSha, now,
      summary:'Reconciled Git ancestry for approved candidate ' + expectedHead,
    });
    db.upsertOrchestratorItem({...item,stage:'MERGED',blockedReason:null,updatedAt:now});
    const updated = {...trial, mergedCommitSha, updatedAt:now};
    const reportMd = renderTrialMarkdown(updated,config.minBlockingSeverity);
    db.upsertTrialRecord({...row, mergedCommitSha, reportMd, payloadJson:JSON.stringify(updated), updatedAt:now});
    db.deleteTaskStatus(id,{eventType:'status_delete',detail:'Already integrated on main',timestamp:now});
    db.appendTaskEvent({slug:id,eventType:'integration_history_repaired',detail:outcome.id,timestamp:now});
    return {result:{slug:id,candidateHead:expectedHead,ledgerStatus:'MERGED',mergedCommitSha}, reportMd};
  }));
  // Only refresh projections still owned by the same transition.
  withStateDb(root, db => db.runInTransaction(() => {
    if (db.getWorkOrder(id)?.status === 'MERGED' && !db.getTaskStatus(id) && db.getTrialRecord(id)?.reportMd === reportMd) {
      removeTaskStatusMirror(root,id);
      writeFileAtomic(reportPath,reportMd);
    }
  }));
  return result;
}
