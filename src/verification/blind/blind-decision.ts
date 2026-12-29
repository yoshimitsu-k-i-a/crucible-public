import type {
  AuditFinding,
  AuditModelOutput,
  BlindConsensusRecord,
  BlindMode,
  ConsensusIssueItem,
  EvaluatorTrialResult,
  ProviderKind,
  SeverityLevel,
  TrialRecord,
  VerdictRecommendation,
} from '../../types.js';

export const EVALUATOR_TRANSPORT_MAX_BYTES: Record<ProviderKind, number> = {
  agy: 180_000,
  codex: 1_000_000,
  claude: 180_000,
};

/** Returns the safe per-prompt UTF-8 byte ceiling for the given evaluator provider. */
export function getEvaluatorTransportMaxBytes(provider: ProviderKind): number {
  return EVALUATOR_TRANSPORT_MAX_BYTES[provider];
}

export type HarnessPayloadFailureCode =
  | 'AUDIT_PAYLOAD_TOO_LARGE'
  | 'INPUT_TOO_LARGE'
  | 'REQUIRED_DIFF_TRUNCATED'
  | 'DOWNSTREAM_TRUNCATED';

export interface HarnessPayloadFailure {
  code: HarnessPayloadFailureCode;
  reason: string;
}

const PAYLOAD_TOO_LARGE_ERROR_RE =
  /AUDIT_PAYLOAD_TOO_LARGE|input_too_large|input exceeds the maximum length|prompt exceeds.*(?:ceiling|limit|max)|payload exceeds.*(?:ceiling|limit|max)|context_length_exceeded|maximum context length/i;

const DOWNSTREAM_TRUNCATION_MARKER_RE =
  /<truncated\s+\d+\s+bytes>|\b(?:audit\s+(?:bundle|input|payload)|evaluation\s+payload)\s+was\s+truncated\b/i;

/** Returns true when an evaluator error message indicates a harness/transport payload-size ceiling violation. */
export function isPayloadTooLargeErrorMessage(msg: string | null | undefined): boolean {
  return typeof msg === 'string' && PAYLOAD_TOO_LARGE_ERROR_RE.test(msg);
}

/** Detects downstream transport truncation markers echoed in a completed evaluator audit output. */
export function detectDownstreamTruncationInAudit(
  audit: AuditModelOutput | null | undefined,
): string | null {
  if (!audit) return null;
  const candidates: string[] = [audit.summary];
  for (const f of audit.findings) {
    candidates.push(f.summary, f.action);
  }
  if (audit.productAlerts) {
    for (const pa of audit.productAlerts) {
      candidates.push(pa.productImpactSummary, pa.contractGap);
    }
  }
  for (const text of candidates) {
    const match = DOWNSTREAM_TRUNCATION_MARKER_RE.exec(text);
    if (match) return match[0];
  }
  return null;
}

/**
 * Single-truth detector for non-retryable harness/transport payload-overflow or truncation failures.
 * Returns null for ordinary code defects so normal bounded blind-fix retries continue to work.
 */
export function detectHarnessPayloadTruncation(
  trial: TrialRecord,
  minBlockingSeverity: SeverityLevel = 4,
): HarnessPayloadFailure | null {
  for (const ev of trial.evaluatorResults) {
    if (ev.status === 'ERROR' && isPayloadTooLargeErrorMessage(ev.errorMessage)) {
      const msg = (ev.errorMessage ?? '').trim();
      const code: HarnessPayloadFailureCode = /AUDIT_PAYLOAD_TOO_LARGE/i.test(msg)
        ? 'AUDIT_PAYLOAD_TOO_LARGE'
        : 'INPUT_TOO_LARGE';
      return { code, reason: msg.replace(/[\r\n]+/g, ' ').slice(0, 320) };
    }
  }
  for (const ev of trial.evaluatorResults) {
    if (ev.status === 'COMPLETED') {
      const marker = detectDownstreamTruncationInAudit(ev.audit);
      if (marker) {
        return {
          code: 'DOWNSTREAM_TRUNCATED',
          reason: `Evaluator "${ev.evaluatorId}" reported downstream payload truncation (${marker}).`,
        };
      }
    }
  }
  const disposition = resolveEffectiveTrialDisposition(trial, minBlockingSeverity);
  if (disposition.unevaluableReasons.includes('required-diff-truncated')) {
    return {
      code: 'REQUIRED_DIFF_TRUNCATED',
      reason: 'Required changed-file diff was truncated from the audit bundle.',
    };
  }
  return null;
}

export interface ComputePanelVerdictOptions {
  requiredEvaluatorIds?: readonly string[];
  quickOnly?: boolean;
  mode?: BlindMode;
  requiredDiffTruncated?: boolean;
  testRefactorScopeAware?: boolean;
  astSummaryIncluded?: boolean;
  visualEvaluationUnavailable?: boolean;
}

export type UnevaluableReason =
  | 'deterministic-failed'
  | 'triage-only'
  | 'required-diff-truncated'
  | 'payload-too-large'
  | 'blackbox-incomplete'
  | 'evaluator-error'
  | 'required-evaluator-missing'
  | 'consensus-error'
  | 'visual-evaluation-unavailable'
  | 'no-completed-evaluators';

export interface EffectiveBlockingFinding {
  issueId?: string;
  evaluatorId: string;
  evaluatorLabel: string;
  finding: AuditFinding;
  sourceRecommendation?: VerdictRecommendation;
}

export interface EffectiveBlackboxFailure {
  issueId?: string;
  evaluatorId: string;
  evaluatorLabel: string;
  filePath: string;
  summary: string;
  severity?: SeverityLevel;
  failureSummary?: string;
  testExcerpt?: string;
  coveredByConsensus: boolean;
}

export interface EffectiveTrialDisposition {
  overallRecommendation: VerdictRecommendation;
  canMerge: boolean;
  pendingEvaluators: string[];
  consensusApplied: boolean;
  blockingFindings: EffectiveBlockingFinding[];
  blockingBlackboxFailures: EffectiveBlackboxFailure[];
  uncoveredBlackboxFailures: EffectiveBlackboxFailure[];
  blockingCount: number;
  unevaluableReasons: UnevaluableReason[];
  perEvaluatorBlockingCount: Record<string, number>;
}

/** Returns true iff consensus reached a final settled verdict (not skipped or `FALLBACK_ERROR`). */
export function isConsensusSettled(
  consensus?: BlindConsensusRecord,
): consensus is BlindConsensusRecord {
  return Boolean(
    consensus &&
      (consensus.status === 'CONVERGED_UNANIMOUS' ||
        consensus.status === 'RESOLVED_MAJORITY' ||
        consensus.status === 'DEADLOCK_TIE_BREAK'),
  );
}

function effectiveAuditRecommendation(
  result: EvaluatorTrialResult,
  minBlockingSeverity: SeverityLevel,
): VerdictRecommendation | null {
  if (!result.audit) return null;
  if (!result.audit.findings.some((f) => f.severity >= minBlockingSeverity)) return 'APPROVE';
  return result.audit.recommendation === 'APPROVE' ? 'FIX' : result.audit.recommendation;
}

const hasValidBlackboxRun = (r: EvaluatorTrialResult): boolean =>
  Boolean(
    r.blackbox?.outcome &&
      r.blackbox.outcome.compiled &&
      r.blackbox.outcome.executed &&
      r.blackbox.outcome.passedTests + r.blackbox.outcome.failedTests > 0,
  );

const sortEffectiveFindings = (items: EffectiveBlockingFinding[]): EffectiveBlockingFinding[] =>
  items.sort(
    (a, b) =>
      b.finding.severity - a.finding.severity ||
      a.evaluatorId.localeCompare(b.evaluatorId) ||
      a.finding.id.localeCompare(b.finding.id),
  );

/**
 * Single effective disposition resolver unifying panel acceptance eligibility,
 * post-consensus blocking findings/black-box failures, and explicit unevaluable reasons.
 */
export function computePanelDisposition(
  deterministicPassed: boolean,
  results: readonly EvaluatorTrialResult[],
  minBlockingSeverity: SeverityLevel = 4,
  consensus?: BlindConsensusRecord,
  options?: ComputePanelVerdictOptions,
): EffectiveTrialDisposition {
  const finalBallots = consensus?.rounds.at(-1)?.ballots ?? [];
  const pendingSet = new Set(
    results.filter((r) => r.status === 'DEFERRED_QUOTA').map((r) => r.evaluatorId),
  );
  for (const b of finalBallots) {
    if (b.status === 'DEFERRED_QUOTA') pendingSet.add(b.evaluatorId);
  }
  const pendingEvaluators = [...pendingSet];
  const completed = results.filter((r) => r.status === 'COMPLETED');
  const settled = isConsensusSettled(consensus);

  const perEvaluatorBlockingCount: Record<string, number> = {};
  for (const r of results) perEvaluatorBlockingCount[r.evaluatorId] = 0;

  const blockingFindings: EffectiveBlockingFinding[] = [];
  const blockingBlackboxFailures: EffectiveBlackboxFailure[] = [];
  const uncoveredBlackboxFailures: EffectiveBlackboxFailure[] = [];

  let overallRecommendation: VerdictRecommendation;
  if (settled) {
    const issueById = new Map(consensus.issues.map((i) => [i.issueId, i]));
    const upheld = consensus.outcomes
      .filter((o) => o.blocking)
      .map((o) => issueById.get(o.issueId))
      .filter((i): i is ConsensusIssueItem => Boolean(i));
    const coveredBbEvals = new Set(
      consensus.issues
        .filter((i) => i.kind === 'blackbox-failure')
        .map((i) => i.sourceEvaluatorId),
    );
    const hasUncoveredBbFailure = completed.some(
      (r) =>
        !coveredBbEvals.has(r.evaluatorId) &&
        r.blackbox?.outcome.compiled &&
        r.blackbox.outcome.failedTests > 0,
    );
    const hasDiscard = upheld.some(
      (i) => i.kind === 'audit-finding' && i.sourceRecommendation === 'CANCEL',
    );
    const hasFix =
      hasUncoveredBbFailure ||
      upheld.some(
        (i) =>
          i.kind === 'blackbox-failure' ||
          (i.kind === 'audit-finding' &&
            (i.sourceRecommendation === 'FIX' ||
              i.sourceRecommendation === 'APPROVE' ||
              !i.sourceRecommendation)),
      );
    const hasPrune = upheld.some(
      (i) => i.kind === 'audit-finding' && i.sourceRecommendation === 'SIMPLIFY',
    );
    overallRecommendation = hasDiscard ? 'CANCEL' : hasFix ? 'FIX' : hasPrune ? 'SIMPLIFY' : 'APPROVE';

    const resultById = new Map(results.map((r) => [r.evaluatorId, r]));
    for (const issue of upheld) {
      if (issue.kind === 'audit-finding') {
        const srcEval = resultById.get(issue.sourceEvaluatorId);
        const origFinding = issue.originalFindingId
          ? srcEval?.audit?.findings.find((f) => f.id === issue.originalFindingId)
          : undefined;
        const finding: AuditFinding = origFinding ?? {
          id: issue.originalFindingId ?? issue.issueId,
          severity: issue.severity,
          category: issue.category ?? 'correctness',
          filePath: issue.filePath,
          summary: issue.summary,
          action: issue.action ?? '',
        };
        blockingFindings.push({
          issueId: issue.issueId,
          evaluatorId: issue.sourceEvaluatorId,
          evaluatorLabel: issue.sourceLabel,
          finding,
          ...(issue.sourceRecommendation ? { sourceRecommendation: issue.sourceRecommendation } : {}),
        });
        perEvaluatorBlockingCount[issue.sourceEvaluatorId] =
          (perEvaluatorBlockingCount[issue.sourceEvaluatorId] ?? 0) + 1;
      } else {
        blockingBlackboxFailures.push({
          issueId: issue.issueId,
          evaluatorId: issue.sourceEvaluatorId,
          evaluatorLabel: issue.sourceLabel,
          filePath: issue.filePath,
          summary: issue.summary,
          severity: issue.severity,
          ...(issue.failureSummary !== undefined ? { failureSummary: issue.failureSummary } : {}),
          ...(issue.testExcerpt !== undefined ? { testExcerpt: issue.testExcerpt } : {}),
          coveredByConsensus: true,
        });
      }
    }

    for (const r of completed) {
      if (coveredBbEvals.has(r.evaluatorId)) continue;
      const o = r.blackbox?.outcome;
      if (o?.compiled && o.failedTests > 0) {
        uncoveredBlackboxFailures.push({
          evaluatorId: r.evaluatorId,
          evaluatorLabel: r.label,
          filePath: o.generatedTestRelPath,
          summary: `Black-box test suite failed (${o.failedTests} failed / ${o.passedTests} passed).`,
          ...(o.failureSummary != null ? { failureSummary: o.failureSummary } : {}),
          ...(r.blackbox?.generated?.testFileContent !== undefined
            ? { testExcerpt: r.blackbox.generated.testFileContent }
            : {}),
          coveredByConsensus: false,
        });
      }
    }
  } else {
    const effectiveRecs = completed
      .map((r) => effectiveAuditRecommendation(r, minBlockingSeverity))
      .filter((r): r is VerdictRecommendation => r !== null);
    const hasBlackboxFailure = completed.some(
      (r) => r.blackbox?.outcome.compiled && r.blackbox.outcome.failedTests > 0,
    );
    overallRecommendation = effectiveRecs.includes('CANCEL')
      ? 'CANCEL'
      : effectiveRecs.includes('FIX') || hasBlackboxFailure
        ? 'FIX'
        : effectiveRecs.includes('SIMPLIFY')
          ? 'SIMPLIFY'
          : 'APPROVE';

    for (const r of completed) {
      const rawBlocking = (r.audit?.findings ?? []).filter(
        (f) => f.severity >= minBlockingSeverity,
      );
      perEvaluatorBlockingCount[r.evaluatorId] = rawBlocking.length;
      for (const finding of rawBlocking) {
        blockingFindings.push({
          evaluatorId: r.evaluatorId,
          evaluatorLabel: r.label,
          finding,
          ...(r.audit?.recommendation ? { sourceRecommendation: r.audit.recommendation } : {}),
        });
      }
      const o = r.blackbox?.outcome;
      if (o?.compiled && o.failedTests > 0) {
        blockingBlackboxFailures.push({
          evaluatorId: r.evaluatorId,
          evaluatorLabel: r.label,
          filePath: o.generatedTestRelPath,
          summary: `Black-box test suite failed (${o.failedTests} failed / ${o.passedTests} passed).`,
          ...(o.failureSummary != null ? { failureSummary: o.failureSummary } : {}),
          ...(r.blackbox?.generated?.testFileContent !== undefined
            ? { testExcerpt: r.blackbox.generated.testFileContent }
            : {}),
          coveredByConsensus: false,
        });
      }
    }
  }

  sortEffectiveFindings(blockingFindings);

  const consensusHealthy =
    finalBallots.every((b) => b.status !== 'ERROR') &&
    finalBallots.filter((b) => b.required).every((b) => b.status === 'COMPLETED');
  const resultById = new Map(results.map((r) => [r.evaluatorId, r]));
  const requiredCovered = options?.requiredEvaluatorIds
    ? options.requiredEvaluatorIds.every((id) => resultById.get(id)?.status === 'COMPLETED')
    : true;
  const notTriage = options?.quickOnly !== true;
  const blackboxExpected = options?.mode === 'blackbox' || options?.mode === 'both';
  const requiredIdSet = new Set(options?.requiredEvaluatorIds ?? []);
  const isRequiredEval = (r: EvaluatorTrialResult): boolean =>
    r.required || requiredIdSet.has(r.evaluatorId);
  const blackboxComplete =
    !blackboxExpected ||
    (completed.some(hasValidBlackboxRun) &&
      completed.filter(isRequiredEval).every(hasValidBlackboxRun));
  const astSummaryCovered =
    options?.testRefactorScopeAware === true && options?.astSummaryIncluded === true;
  const diffComplete = !(
    options?.requiredDiffTruncated === true &&
    !astSummaryCovered &&
    (options.mode !== 'blackbox' || completed.some((r) => r.audit !== null))
  );

  const hasPayloadTooLargeOrTruncated =
    results.some((r) => r.status === 'ERROR' && isPayloadTooLargeErrorMessage(r.errorMessage)) ||
    completed.some((r) => detectDownstreamTruncationInAudit(r.audit) !== null);

  const hasVisualUnavailable =
    options?.visualEvaluationUnavailable === true ||
    results.some((r) => r.status === 'UNAVAILABLE' || r.visualEvaluationStatus === 'unavailable');

  const visualMismatch = completed.some(r => r.audit?.visualComparisons?.some(c => c.verdict !== 'PASS'));
  if ((hasVisualUnavailable || visualMismatch) && overallRecommendation === 'APPROVE') {
    overallRecommendation = 'FIX';
  }

  const canAccept =
    deterministicPassed &&
    !visualMismatch &&
    !hasPayloadTooLargeOrTruncated &&
    results.every((r) => r.status !== 'ERROR' && r.status !== 'UNAVAILABLE') &&
    results.filter((r) => r.required).every((r) => r.status === 'COMPLETED') &&
    consensusHealthy &&
    completed.length > 0 &&
    overallRecommendation === 'APPROVE' &&
    requiredCovered &&
    notTriage &&
    blackboxComplete &&
    diffComplete &&
    !hasVisualUnavailable;

  const unevaluableReasons: UnevaluableReason[] = [];
  if (!deterministicPassed) unevaluableReasons.push('deterministic-failed');
  if (!notTriage) unevaluableReasons.push('triage-only');
  if (!diffComplete) unevaluableReasons.push('required-diff-truncated');
  if (hasPayloadTooLargeOrTruncated) unevaluableReasons.push('payload-too-large');
  if (!blackboxComplete) unevaluableReasons.push('blackbox-incomplete');
  if (hasVisualUnavailable) unevaluableReasons.push('visual-evaluation-unavailable');
  if (results.some((r) => r.status === 'ERROR')) unevaluableReasons.push('evaluator-error');
  if (!requiredCovered || results.filter((r) => r.required).some((r) => r.status !== 'COMPLETED')) {
    unevaluableReasons.push('required-evaluator-missing');
  }
  if (!consensusHealthy || consensus?.status === 'FALLBACK_ERROR') {
    unevaluableReasons.push('consensus-error');
  }
  if (completed.length === 0) unevaluableReasons.push('no-completed-evaluators');

  const blockingCount =
    blockingFindings.length + blockingBlackboxFailures.length + uncoveredBlackboxFailures.length;

  return {
    overallRecommendation,
    canMerge: canAccept,
    pendingEvaluators,
    consensusApplied: settled,
    blockingFindings,
    blockingBlackboxFailures,
    uncoveredBlackboxFailures,
    blockingCount,
    unevaluableReasons,
    perEvaluatorBlockingCount,
  };
}

/** Resolves effective disposition directly from a persisted or in-memory `TrialRecord`. */
export function resolveEffectiveTrialDisposition(
  trial: TrialRecord,
  minBlockingSeverity: SeverityLevel = 4,
  options?: Pick<ComputePanelVerdictOptions, 'requiredEvaluatorIds'>,
): EffectiveTrialDisposition {
  const effectiveMode: BlindMode = trial.blackboxDegraded ? 'audit' : trial.mode;
  const hasBoundVisuals = Boolean(trial.visualAttachmentIds?.length);
  const expectedVisualHash = trial.visualAttachmentsHash?.trim() ?? '';
  const completedResults = trial.evaluatorResults.filter((r) => r.status === 'COMPLETED');
  const visualEvaluationUnavailable =
    trial.visualEvaluationStatus === 'unavailable' ||
    (hasBoundVisuals &&
      completedResults.length > 0 &&
      (trial.visualEvaluationStatus !== 'evaluated' ||
        completedResults.some(
          (r) =>
            r.visualEvaluationStatus !== 'evaluated' ||
            (Boolean(expectedVisualHash) && r.visualAttachmentsHash !== expectedVisualHash),
        )));
  return computePanelDisposition(
    trial.deterministicPassed,
    trial.evaluatorResults,
    minBlockingSeverity,
    trial.consensus,
    {
      ...(options?.requiredEvaluatorIds ? { requiredEvaluatorIds: options.requiredEvaluatorIds } : {}),
      ...(trial.quickOnly !== undefined ? { quickOnly: trial.quickOnly } : {}),
      mode: effectiveMode,
      ...(trial.requiredDiffTruncated !== undefined
        ? { requiredDiffTruncated: trial.requiredDiffTruncated }
        : {}),
      ...(visualEvaluationUnavailable
        ? { visualEvaluationUnavailable: true }
        : {}),
    },
  );
}

/** Returns a concise truthful verdict summary; never emits 'APPROVE' when `trial.canMerge` is false. */
export function formatTrialVerdictSummary(
  trial: Pick<TrialRecord, 'canMerge' | 'deterministicPassed' | 'overallRecommendation' | 'evaluatorResults' | 'consensus' | 'mode' | 'quickOnly' | 'requiredDiffTruncated' | 'blackboxDegraded' | 'visualAttachmentIds' | 'visualAttachmentsHash' | 'visualEvaluationStatus'>,
  minBlockingSeverity: SeverityLevel = 4,
): string {
  if (trial.canMerge) return 'APPROVE';
  const disp = resolveEffectiveTrialDisposition(trial as TrialRecord, minBlockingSeverity);
  if (disp.overallRecommendation !== 'APPROVE') {
    return disp.overallRecommendation;
  }
  if (trial.overallRecommendation && trial.overallRecommendation !== 'APPROVE') {
    return trial.overallRecommendation;
  }
  if (disp.unevaluableReasons.length > 0) {
    const errMsg = trial.evaluatorResults
      .find((r) => r.status === 'ERROR' && r.errorMessage?.trim())
      ?.errorMessage?.replace(/\s+/g, ' ')
      .trim()
      .slice(0, 120);
    return `INCOMPLETE (${disp.unevaluableReasons.join(', ')})${errMsg ? `: ${errMsg}` : ''}`;
  }
  return 'BLOCKED';
}

/** Produces concise overview note and actionable guidance separating defects from unevaluable states. */
export function describeBlindActionNeeded(
  slug: string,
  disposition: EffectiveTrialDisposition,
  minBlockingSeverity: SeverityLevel = 4,
  trialsDir = 'docs/trials',
): { shortNote: string; actionItemText: string } {
  if (disposition.unevaluableReasons.includes('payload-too-large')) {
    const reasons = disposition.unevaluableReasons.join(', ');
    return {
      shortNote: 'Blind: 評価未完了 (入力上限超過/切断のため自動リトライ停止)',
      actionItemText: `Blind監査は評価未完了 (${reasons}) です (\`${trialsDir}/${slug}.md\`)。入力上限超過/切断のため自動リトライを即時停止しました。WorkOrder を極小スコープに分割したうえで \`crucible blind ${slug} --mode both\` を実行してください。`,
    };
  }
  const levelLabel = minBlockingSeverity === 5 ? 'L5' : `L${minBlockingSeverity}-L5`;
  if (disposition.blockingFindings.length > 0) {
    return {
      shortNote: `Blind: ${disposition.overallRecommendation} (${levelLabel}指摘 ${disposition.blockingFindings.length}件)`,
      actionItemText: `Blind監査で ${levelLabel} 指摘があります (\`${trialsDir}/${slug}.md\`)。修正ループや \`discard\` の前に \`crucible debate ${slug}\` や \`crucible consult --session <id>\` で合意形成・原因再検証を検討してください。`,
    };
  }
  const bbCount =
    disposition.blockingBlackboxFailures.length + disposition.uncoveredBlackboxFailures.length;
  if (bbCount > 0) {
    return {
      shortNote: `Blind: ${disposition.overallRecommendation} (Black-box失敗 ${bbCount}件)`,
      actionItemText: `Blind監査で Black-box テスト失敗が ${bbCount} 件あります (\`${trialsDir}/${slug}.md\`)。原因を修正するか \`crucible consult "..." --slug ${slug}\` で調査してください。`,
    };
  }
  if (disposition.unevaluableReasons.length > 0) {
    const reasons = disposition.unevaluableReasons.join(', ');
    const cmdHint = disposition.unevaluableReasons.includes('visual-evaluation-unavailable')
      ? `画像入力に対応した評価バックエンドで \`crucible blind ${slug} --mode audit\` または \`crucible reverify ${slug}\` を実行してください。`
      : disposition.unevaluableReasons.includes('required-diff-truncated')
        ? `\`maxBundleBytes\` / \`auditExcludeGlobs\` を確認の上 \`crucible blind ${slug} --mode both\` を実行してください。`
        : disposition.unevaluableReasons.includes('required-evaluator-missing')
          ? `\`crucible reverify ${slug}\` または \`crucible blind ${slug} --mode both\` を実行してください。`
          : `\`crucible blind ${slug} --mode both\` を再実行してください。`;
    return {
      shortNote: `Blind: 評価未完了 (${reasons})`,
      actionItemText: `Blind監査は評価未完了 (${reasons}) です (\`${trialsDir}/${slug}.md\`)。${cmdHint}`,
    };
  }
  return {
    shortNote: `Blind: ${disposition.overallRecommendation} (要対応)`,
    actionItemText: `Blind監査を確認してください (\`${trialsDir}/${slug}.md\`)。`,
  };
}
