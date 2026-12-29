import type { GateReceiptBindingExpected } from '../../governance/protocol/task-contract.js';
import type {
  GateReceipt,
  GateReceiptE2eStatus,
  GateReceiptSemanticContractStatus,
  TaskStatusRecord,
  VerificationResult,
  VerifyStepResult,
} from '../../types.js';

const FAST_TIER_SKIP_DETAILS = new Set([
  'skipped (tier=full)',
  'skipped (tier=fast fallback)',
]);

const SYNTHETIC_UNRELEASABLE_STEPS = new Set([
  'blind-fix-invalidated',
  'prior-unresolved-failure',
]);

export type VerifyStatusLike = Pick<
  TaskStatusRecord,
  'phase' | 'headSha' | 'verifyPassed' | 'verifyAttempts' | 'note'
> & {
  verification?: VerificationResult;
  gateReceipt?: GateReceipt;
};

export interface VerifyWorktreeJudgment {
  phase: 'STARTED' | 'VERIFIED_READY' | 'VERIFY_FAILED';
  verifiedSha: string | null;
  verifyPassed: boolean | null;
  verifyAttempts: number;
  verification: VerificationResult;
  note: string;
  shouldWriteVerifyEvidence: boolean;
  skippedFull: boolean;
  headChangedDuringRun: boolean;
  retainedPriorFailure: boolean;
  cleanPass: boolean;
}

/** Returns true iff any step was skipped specifically because of `tier: 'fast'`. */
export function hasFastTierSkippedStep(steps: readonly VerifyStepResult[] | undefined): boolean {
  if (!steps || steps.length === 0) return false;
  return steps.some((s) => FAST_TIER_SKIP_DETAILS.has(s.detail));
}

/** Returns true when `prev` represents the same verification target state (fail-closed if no receipt exists). */
export function isSameVerifyTargetState(
  prev: VerifyStatusLike | null | undefined,
  headSha: string,
  expectedBinding: GateReceiptBindingExpected,
): boolean {
  if (!prev || prev.headSha !== headSha) return false;
  const prevReceipt = prev.gateReceipt ?? prev.verification?.gateReceipt;
  if (!prevReceipt) return true;
  return (
    prevReceipt.baseSha === expectedBinding.baseSha &&
    prevReceipt.candidateSha === expectedBinding.candidateSha &&
    prevReceipt.contractHash === expectedBinding.contractHash &&
    prevReceipt.verifyConfigHash === expectedBinding.verifyConfigHash &&
    prevReceipt.surfaceHash === expectedBinding.surfaceHash
  );
}

/** Determines whether a passing run is sufficient to release an unresolved failure on the same target state. */
export function canReleaseUnresolvedVerifyFailure(params: {
  prev: VerifyStatusLike;
  currentSteps: readonly VerifyStepResult[];
  skippedFull: boolean;
  noWriteGuard: boolean;
}): boolean {
  if (!params.skippedFull && !params.noWriteGuard) return true;
  const prevFailedSteps = [
    ...new Set(
      (params.prev.verification?.steps ?? [])
        .filter((s) => !s.passed)
        .map((s) => s.step),
    ),
  ];
  if (prevFailedSteps.length === 0) return false;
  if (prevFailedSteps.some((step) => SYNTHETIC_UNRELEASABLE_STEPS.has(step))) return false;
  return prevFailedSteps.every((stepName) =>
    params.currentSteps.some((s) => s.step === stepName && s.passed && s.skipped !== true),
  );
}

function mergeRetainedFailuresIntoFailedVerification(
  prev: VerifyStatusLike,
  currentResult: VerificationResult,
): VerificationResult {
  const prevFailedEntries = (prev.verification?.steps ?? []).filter((s) => !s.passed);
  const nextSteps = [...currentResult.steps];
  if (prevFailedEntries.length === 0) {
    if (!nextSteps.some((s) => s.step === 'prior-unresolved-failure' && !s.passed)) {
      nextSteps.push({
        step: 'prior-unresolved-failure',
        passed: false,
        durationMs: 0,
        detail: prev.note || 'Prior unresolved verification failure retained',
      });
    }
    return { ...currentResult, passed: false, steps: nextSteps };
  }
  for (const entry of prevFailedEntries) {
    const hasExecutedCurrent = nextSteps.some((s) => s.step === entry.step && s.skipped !== true);
    if (hasExecutedCurrent) continue;
    const skippedIdx = nextSteps.findIndex((s) => s.step === entry.step && s.skipped === true);
    if (skippedIdx >= 0) nextSteps[skippedIdx] = entry;
    else nextSteps.push(entry);
  }
  return { ...currentResult, passed: false, steps: nextSteps };
}

/**
 * Separates (a) local invocation pass/fail, (b) unresolved failure retention on the target state,
 * and (c) acceptance / blind-cache eligibility (`VERIFIED_READY`, `verifiedSha`, `verifyPassed: true`).
 */
export function resolveVerifyWorktreeJudgment(params: {
  prev: VerifyStatusLike | null | undefined;
  headSha: string;
  preRunHeadSha?: string;
  expectedBinding: GateReceiptBindingExpected;
  currentResult: VerificationResult;
  rawPassed: boolean;
  tier: 'fast' | 'full';
  noWriteGuard: boolean;
  dirtyCount: number;
  e2eStatus: GateReceiptE2eStatus;
  semanticContractStatus: GateReceiptSemanticContractStatus;
  locNote: string;
  summarizeFailureLine: (detail: string, maxLen?: number) => string;
}): VerifyWorktreeJudgment {
  const headChangedDuringRun =
    params.preRunHeadSha !== undefined && params.preRunHeadSha !== params.headSha;
  const skippedFull =
    params.tier === 'fast' && hasFastTierSkippedStep(params.currentResult.steps);
  const hasGatePending =
    params.e2eStatus === 'pending' || params.semanticContractStatus === 'pending';
  const prevUnresolved =
    params.prev != null &&
    (params.prev.phase === 'VERIFY_FAILED' || params.prev.verifyPassed === false);
  const sameTargetFailure =
    prevUnresolved &&
    isSameVerifyTargetState(params.prev, params.headSha, params.expectedBinding);
  const retainedPriorFailure =
    params.currentResult.passed &&
    sameTargetFailure &&
    // Matching the full command set does not turn a fast request into
    // explicit authorization to clear a failure on the same target.
    (params.tier === 'fast' || !canReleaseUnresolvedVerifyFailure({
      prev: params.prev!,
      currentSteps: params.currentResult.steps,
      skippedFull,
      noWriteGuard: params.noWriteGuard,
    }));
  const cleanPass =
    params.currentResult.passed &&
    !retainedPriorFailure &&
    !headChangedDuringRun &&
    params.dirtyCount === 0 &&
    !skippedFull &&
    !params.noWriteGuard &&
    !hasGatePending;

  if (!params.currentResult.passed) {
    const failed = params.currentResult.steps.find((s) => !s.passed);
    const verification =
      sameTargetFailure && (params.tier === 'fast' || params.noWriteGuard)
        ? mergeRetainedFailuresIntoFailedVerification(params.prev!, params.currentResult)
        : params.currentResult;
    const note = !params.rawPassed
      ? `検証失敗 [${failed?.step ?? 'verify'}]: ${params.summarizeFailureLine(failed?.detail ?? '', 60)}`
      : params.e2eStatus === 'failed'
        ? 'Layer-2 E2E 失敗中 (再検証要)'
        : '意味契約検証 失敗中 (再検証要)';
    return {
      phase: 'VERIFY_FAILED',
      verifiedSha: null,
      verifyPassed: false,
      verifyAttempts: (params.prev?.verifyAttempts ?? 0) + 1,
      verification,
      note,
      shouldWriteVerifyEvidence: true,
      skippedFull,
      headChangedDuringRun,
      retainedPriorFailure: false,
      cleanPass: false,
    };
  }

  if (retainedPriorFailure) {
    const prevFailedNames = [
      ...new Set(
        (params.prev!.verification?.steps ?? [])
          .filter((s) => !s.passed)
          .map((s) => s.step),
      ),
    ];
    const reasonTag = params.noWriteGuard ? '--no-write-guard' : 'tier=fast';
    const note =
      prevFailedNames.length > 0
        ? `検証失敗保持中 [${prevFailedNames.join(',')}] (${reasonTag}では未解除)`
        : `検証失敗保持中 (${reasonTag}では未解除)`;
    return {
      phase: 'VERIFY_FAILED',
      verifiedSha: null,
      verifyPassed: false,
      verifyAttempts: params.prev!.verifyAttempts,
      verification: params.prev!.verification ?? params.currentResult,
      note,
      shouldWriteVerifyEvidence: false,
      skippedFull,
      headChangedDuringRun,
      retainedPriorFailure: true,
      cleanPass: false,
    };
  }

  if (cleanPass) {
    return {
      phase: 'VERIFIED_READY',
      verifiedSha: params.headSha,
      verifyPassed: true,
      verifyAttempts: params.prev?.verifyAttempts ?? 0,
      verification: params.currentResult,
      note: `通常検証 PASS (${params.locNote})`,
      shouldWriteVerifyEvidence: true,
      skippedFull: false,
      headChangedDuringRun: false,
      retainedPriorFailure: false,
      cleanPass: true,
    };
  }

  const note = headChangedDuringRun
    ? '検証中にHEADが変更されました (再検証要)'
    : params.e2eStatus === 'pending'
      ? 'Layer-2 E2E 未実行 (再検証要)'
      : params.semanticContractStatus === 'pending'
        ? '意味契約検証 未実行 (再検証要)'
        : params.noWriteGuard
          ? 'Write Guard 無効で通過 (accept時に再検証要)'
          : skippedFull
            ? '高速検証 PASS (accept前にfull検証要)'
            : `検証 PASS (未コミット変更 ${params.dirtyCount}件)`;
  return {
    phase: 'STARTED',
    verifiedSha: null,
    verifyPassed: null,
    verifyAttempts: params.prev?.verifyAttempts ?? 0,
    verification: params.currentResult,
    note,
    shouldWriteVerifyEvidence: false,
    skippedFull,
    headChangedDuringRun,
    retainedPriorFailure: false,
    cleanPass: false,
  };
}
