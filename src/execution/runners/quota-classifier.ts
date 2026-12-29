export interface QuotaClassification { isQuotaExhausted: boolean; summary: string; }
export interface EvaluatorFallbackClassification { shouldFallback: boolean; isQuotaExhausted: boolean; summary: string; }

const NON_QUOTA_PATTERNS: readonly RegExp[] = [
  /\bENOENT\b/i, /\bis not recognized as an internal or external command\b/i, /\binvalid_json_schema\b/i,
  /\binvalid schema\b/i, /\bnot logged in\b/i, /\blogin required\b/i, /\bunauthorized\b/i, /\bauthentication failed\b/i, /\b401\b/,
  /\bAUDIT_PAYLOAD_TOO_LARGE\b/i, /\binput_too_large\b/i, /input exceeds the maximum length/i,
  /\bcontext_length_exceeded\b/i, /maximum context length/i,
];

const QUOTA_PATTERNS: readonly RegExp[] = [
  /\b429\b/, /\brate[\s_-]*limit(?:ed|s)?\b/i, /\busage[\s_-]*limit(?:ed|s)?\b/i, /\binsufficient[\s_-]*quota\b/i,
  /\bquota\s*(?:exceeded|exhausted|limit|reached)\b/i, /\bexhausted\s+your\s+quota\b/i, /\bMODEL_CAPACITY_EXHAUSTED\b/i,
  /\bprepaid\s+balance\s+is\s+insufficient\b/i, /\bhit\s+(?:your|the)\s+(?:[\w-]+\s+)*limit\b/i, /\blimit\s+reached\b/i,
  /\breached\s+(?:your|the)\s+(?:[\w-]+\s+)*limit\b/i, /\bresets\s+(?:at|in|on|\d)/i, /\bcredit\s+balance\s+is\s+too\s+low\b/i,
  /\bbilling[\s_-]*hard[\s_-]*limit\b/i, /\btoo\s+many\s+requests\b/i, /\btry\s+again\s+later\b/i, /\bplan\s+limit\b/i,
  /\bfable[\s_-]*(?:weekly[\s_-]*)?(?:usage[\s_-]*)?(?:limit|cap|quota)\b/i,
  /\b(?:weekly|spending|session)[\s_-]*(?:usage[\s_-]*)?(?:limit|cap)\b/i,
  /\bout\s+of\s+(?:(?:extra|fable|weekly|session)\s+)?usage(?:\s+credits?)?\b/i, /\bexceeded\s+your\s+current\s+quota\b/i,
  /\busage[\s_-]*credits?\s+(?:exhausted|depleted|exceeded|insufficient|limit|reached)\b/i,
  /\bno\s+(?:remaining\s+)?usage[\s_-]*credits?\b/i,
  /\bextra\s+usage\s+(?:limit|exhausted|depleted|required)\b/i,
];

const MODEL_UNAVAILABLE_PATTERNS: readonly RegExp[] = [
  /\bis not recognized as a known model\b/i,
  /\bisn'?t available\b/i,
  /\bmodel\b.*\bnot available\b/i,
  /\b503\b/,
];

const summarizeClassifierMsg = (trimmed: string): string => trimmed.replace(/\s+/g, ' ').slice(0, 240);

/**
 * Classifies CLI failure messages into quota/usage exhaustion vs hard configuration/runtime errors.
 * Missing binaries, schema bugs, and missing logins are explicitly excluded so misconfiguration fails fast.
 */
export function classifyQuotaExhaustion(rawMessage: string): QuotaClassification {
  const trimmed = rawMessage.trim();
  if (!trimmed || NON_QUOTA_PATTERNS.some((p) => p.test(trimmed))) return { isQuotaExhausted: false, summary: '' };
  if (QUOTA_PATTERNS.some((p) => p.test(trimmed))) return { isQuotaExhausted: true, summary: summarizeClassifierMsg(trimmed) };
  return { isQuotaExhausted: false, summary: '' };
}

/**
 * Classifies evaluator failures into whether `quotaFallback` should trigger (quota exhaustion or model/provider
 * unavailability) while distinguishing quota exhaustion for `DEFERRED_QUOTA` deferral.
 */
export function classifyEvaluatorFallbackReason(rawMessage: string): EvaluatorFallbackClassification {
  const quota = classifyQuotaExhaustion(rawMessage);
  if (quota.isQuotaExhausted) return { shouldFallback: true, isQuotaExhausted: true, summary: quota.summary };
  const trimmed = rawMessage.trim();
  if (!trimmed || NON_QUOTA_PATTERNS.some((p) => p.test(trimmed))) {
    return { shouldFallback: false, isQuotaExhausted: false, summary: '' };
  }
  if (MODEL_UNAVAILABLE_PATTERNS.some((p) => p.test(trimmed))) {
    return { shouldFallback: true, isQuotaExhausted: false, summary: summarizeClassifierMsg(trimmed) };
  }
  return { shouldFallback: false, isQuotaExhausted: false, summary: '' };
}

export const DEFAULT_AGY_RETRY_DELAYS_MS: readonly number[] = [2_000, 5_000, 10_000];

const PERMANENT_AGY_ERROR_PATTERNS: readonly RegExp[] = [
  /\bis not recognized as a known model\b/i,
  /\bAUDIT_PAYLOAD_TOO_LARGE\b/i, /\binput_too_large\b/i, /input exceeds the maximum length/i,
  /\bcontext_length_exceeded\b/i, /maximum context length/i,
];

const TRANSIENT_AGY_ERROR_PATTERNS: readonly RegExp[] = [
  /\b50[024]\b/, /\btime(?:d\s+)?out\b/i, /\bETIMEDOUT\b/i, /\bECONNRESET\b/i, /\bECONNREFUSED\b/i,
  /\bEPIPE\b/i, /\bsocket\s+hang\s+up\b/i, /\boverloaded\b/i, /\btemporarily\s+unavailable\b/i,
  /\bservice\s+unavailable\b/i, /\binternal\s+error\b/i,
];

/** Returns true for transient or quota/availability errors on `agy` that warrant progressive retry before fallback. */
export function isRetryableAgyError(rawMessage: string): boolean {
  const trimmed = rawMessage.trim();
  if (!trimmed || NON_QUOTA_PATTERNS.some((p) => p.test(trimmed)) || PERMANENT_AGY_ERROR_PATTERNS.some((p) => p.test(trimmed))) {
    return false;
  }
  return classifyEvaluatorFallbackReason(trimmed).shouldFallback || TRANSIENT_AGY_ERROR_PATTERNS.some((p) => p.test(trimmed));
}

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Retries an `agy` invocation with progressive backoff on retryable errors before surfacing failure/fallback. */
export async function retryAgyInvocation<T>(
  fn: () => Promise<T>,
  options?: { delaysMs?: readonly number[]; sleep?: (ms: number) => Promise<void> },
): Promise<T> {
  const delays = options?.delaysMs ?? DEFAULT_AGY_RETRY_DELAYS_MS;
  const sleep = options?.sleep ?? defaultSleep;
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await fn();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!isRetryableAgyError(msg) || attempt >= delays.length) throw err;
      await sleep(delays[attempt]!);
    }
  }
}
