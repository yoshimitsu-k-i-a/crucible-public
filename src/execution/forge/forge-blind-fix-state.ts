import type { VerificationResult } from '../../types.js';

export type BlindFixExitReason =
  | 'completed'
  | 'timeout'
  | 'verify_failed'
  | 'quota'
  | 'breaker'
  | 'crash';

const oneLine = (text: string, maxLen = 140): string =>
  Array.from(text.replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim()).slice(0, maxLen).join('');

/**
 * Returns a copy of `vr` marked failed for a new or unknown `HEAD`, completely omitting stale
 * `contractHash` and `gateReceipt` keys without mutating the input object or its `steps` array.
 */
export function invalidateVerificationForHead(
  vr: VerificationResult,
  detail: string,
): VerificationResult {
  return {
    targetDir: vr.targetDir,
    passed: false,
    productionFiles: vr.productionFiles,
    productionLines: vr.productionLines,
    maxProductionLines: vr.maxProductionLines,
    steps: [
      ...vr.steps,
      {
        step: 'blind-fix-invalidated',
        passed: false,
        durationMs: 0,
        detail,
      },
    ],
    ...(vr.testHygiene !== undefined ? { testHygiene: vr.testHygiene } : {}),
    ...(vr.structuralRatchet !== undefined ? { structuralRatchet: vr.structuralRatchet } : {}),
  };
}

export interface BlindFixExceptionState {
  headAdvancedOrUnknown: boolean;
  persistedHeadSha: string | null;
  verification: VerificationResult;
  verifyPassed: boolean;
  shouldClearArtifacts: boolean;
  note: string;
  eventDetail: string;
}

/** Computes persisted state transitions when `forge-blind-fix` surgeon or commit fails mid-flight. */
export function resolveBlindFixExceptionState(params: {
  preFixSha: string;
  probedHeadSha: string | null;
  prevVerification: VerificationResult;
  exitReason: BlindFixExitReason;
  errorMessage: string;
  attempt: number;
  maxReviewFixes: number;
  logRelPath: string;
}): BlindFixExceptionState {
  const pre = params.preFixSha.trim();
  const probed = params.probedHeadSha?.trim() || null;
  const headAdvancedOrUnknown = probed === null || probed !== pre;
  const note = `Blind自動修正失敗: ${oneLine(params.errorMessage, 56)}`;
  const eventDetail = `[${params.exitReason}] ${params.errorMessage} (attempt=${params.attempt}/${params.maxReviewFixes}, log=${params.logRelPath})`;

  if (headAdvancedOrUnknown) {
    const headLabel = probed ? probed.slice(0, 7) : 'unknown';
    const verification = invalidateVerificationForHead(
      params.prevVerification,
      `Blind auto-fix failed after HEAD moved (${pre.slice(0, 7)} -> ${headLabel}): ${params.errorMessage}`,
    );
    return {
      headAdvancedOrUnknown: true,
      persistedHeadSha: probed,
      verification,
      verifyPassed: false,
      shouldClearArtifacts: true,
      note,
      eventDetail,
    };
  }

  return {
    headAdvancedOrUnknown: false,
    persistedHeadSha: pre,
    verification: params.prevVerification,
    verifyPassed: params.prevVerification.passed,
    shouldClearArtifacts: false,
    note,
    eventDetail,
  };
}

export interface PostFixVerifyExceptionState {
  persistedHeadSha: string | null;
  verification: VerificationResult;
  verifyPassed: false;
  note: string;
  eventDetail: string;
}

/** Computes invalidated `VERIFY_FAILED` state when post-fix verify/E2E/receipt handling throws. */
export function resolvePostFixVerifyExceptionState(params: {
  preFixSha: string;
  postFixSha: string | null;
  prevVerification: VerificationResult;
  exitReason: BlindFixExitReason;
  errorMessage: string;
  attempt: number;
  maxReviewFixes: number;
  logRelPath: string;
}): PostFixVerifyExceptionState {
  const post = params.postFixSha?.trim() || null;
  const postLabel = post ?? 'unknown';
  const shortPost = post ? post.slice(0, 7) : 'unknown';
  const verification = invalidateVerificationForHead(
    params.prevVerification,
    `Post-fix verification threw at ${postLabel} (preFix=${params.preFixSha.slice(0, 7)}): ${params.errorMessage}`,
  );
  return {
    persistedHeadSha: post,
    verification,
    verifyPassed: false,
    note: `Blind修正後の検証例外 (${shortPost}): ${oneLine(params.errorMessage, 48)}`,
    eventDetail: `[${params.exitReason}] post-fix verification threw at ${postLabel}: ${params.errorMessage} (blindFixAttempt=${params.attempt}/${params.maxReviewFixes}, log=${params.logRelPath})`,
  };
}
