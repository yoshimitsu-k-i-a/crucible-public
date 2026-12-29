import { describe, expect, it } from 'vitest';
import {
  classifyEvaluatorFallbackReason,
  classifyQuotaExhaustion,
  DEFAULT_AGY_RETRY_DELAYS_MS,
  isRetryableAgyError,
  retryAgyInvocation,
} from '../../../src/execution/runners/quota-classifier.js';

describe('classifyQuotaExhaustion', () => {
  it('classifies HTTP 429 and provider rate/usage limits as quota exhaustion', () => {
    const samples = [
      'HTTP 429 Too Many Requests: please try again later',
      "You've hit your usage limit. Upgrade to Pro or wait until resets at 14:00 UTC.",
      'Error: insufficient_quota — exceeded your current quota',
      'rate_limit_error: Rate limit reached for model opus',
      "claude failed (code 1): You've hit your 5-hour limit · resets 10:40am (Asia/Tokyo)",
      'Claude failed: Out of extra usage, limit reached for this billing cycle',
      'Credit balance is too low to execute request',
      'You have exhausted your quota on this model.',
      'RESOURCE_EXHAUSTED: MODEL_CAPACITY_EXHAUSTED for gemini-pro-orchestrator',
      'Prepaid balance is insufficient for this request',
      'Fable limit reached for this account',
      'You have reached your Fable weekly limit · resets Monday',
      'Weekly usage cap reached for Claude Code',
      'Out of Fable usage credits; please wait for reset',
      'Out of usage credits for this billing period',
      'Error: usage credits exhausted',
      'Extra usage required to continue this session',
    ];
    for (const msg of samples) {
      const result = classifyQuotaExhaustion(msg);
      expect(result.isQuotaExhausted, `Expected quota match for: ${msg}`).toBe(true);
      expect(result.summary.length).toBeGreaterThan(0);
    }
  });

  it('never misclassifies binary missing, schema errors, or login failures as quota exhaustion', () => {
    const nonQuota = [
      'spawn codex ENOENT',
      "'claude' is not recognized as an internal or external command",
      '401 Unauthorized: Not logged in. Please run login.',
      'login required before running headless mode',
      'invalid_json_schema: missing required field',
      'Authentication failed due to expired token',
      '',
    ];
    for (const msg of nonQuota) {
      const result = classifyQuotaExhaustion(msg);
      expect(result.isQuotaExhausted, `Expected non-quota for: ${msg}`).toBe(false);
    }
  });

  it('classifies evaluator fallback reasons across quota, unavailability, and hard errors', () => {
    const cases: Array<{ msg: string; shouldFallback: boolean; isQuotaExhausted: boolean }> = [
      { msg: 'MODEL_CAPACITY_EXHAUSTED', shouldFallback: true, isQuotaExhausted: true },
      { msg: 'You have exhausted your quota', shouldFallback: true, isQuotaExhausted: true },
      { msg: 'Model "orchestrator-claude-opus-5-5-high" is not recognized as a known model', shouldFallback: true, isQuotaExhausted: false },
      { msg: "Claude Opus 5.5 isn't available on this plan", shouldFallback: true, isQuotaExhausted: false },
      { msg: "Fable isn't available on this plan", shouldFallback: true, isQuotaExhausted: false },
      { msg: 'Requested model is currently not available', shouldFallback: true, isQuotaExhausted: false },
      { msg: 'HTTP 503 Service Unavailable', shouldFallback: true, isQuotaExhausted: false },
      { msg: 'invalid_json_schema: missing required field', shouldFallback: false, isQuotaExhausted: false },
      { msg: 'invalid schema: 503 field type invalid', shouldFallback: false, isQuotaExhausted: false },
      { msg: '401 Unauthorized: login required', shouldFallback: false, isQuotaExhausted: false },
      { msg: 'spawn agy ENOENT', shouldFallback: false, isQuotaExhausted: false },
    ];
    for (const c of cases) {
      const res = classifyEvaluatorFallbackReason(c.msg);
      expect({ shouldFallback: res.shouldFallback, isQuotaExhausted: res.isQuotaExhausted }, c.msg).toEqual({
        shouldFallback: c.shouldFallback,
        isQuotaExhausted: c.isQuotaExhausted,
      });
      if (c.shouldFallback) expect(res.summary.length).toBeGreaterThan(0);
    }
  });

  it('classifies retryable agy errors vs permanent/auth/binary/schema errors', () => {
    expect(DEFAULT_AGY_RETRY_DELAYS_MS).toEqual([2_000, 5_000, 10_000]);
    const cases: Array<[string, boolean]> = [
      ['HTTP 503 Service Unavailable', true],
      ['HTTP 429 Too Many Requests: try again later', true],
      ['RESOURCE_EXHAUSTED: MODEL_CAPACITY_EXHAUSTED', true],
      ['Requested model is currently not available', true],
      ["Claude Opus 5.5 isn't available on this plan", true],
      ['502 Bad Gateway', true],
      ['504 Gateway Timeout', true],
      ['500 Internal Server Error', true],
      ['Request timed out (ETIMEDOUT)', true],
      ['read ECONNRESET / socket hang up', true],
      ['connect ECONNREFUSED 127.0.0.1:443', true],
      ['write EPIPE', true],
      ['Backend overloaded, temporarily unavailable', true],
      ['internal error from upstream', true],
      ['', false],
      ['   ', false],
      ['Model "orchestrator-claude-opus-5-5-high" is not recognized as a known model', false],
      ['401 Unauthorized: login required', false],
      ['Authentication failed', false],
      ['spawn agy ENOENT', false],
      ["'agy' is not recognized as an internal or external command", false],
      ['invalid_json_schema: missing required field', false],
      ['invalid schema: 503 field type invalid', false],
    ];
    for (const [msg, expected] of cases) {
      expect(isRetryableAgyError(msg), `isRetryableAgyError(${JSON.stringify(msg)})`).toBe(expected);
    }
  });

  it('retryAgyInvocation uses progressive delays, retries up to 3 times, and fails fast on non-retryable errors', async () => {
    for (const failCount of [1, 2, 3]) {
      let calls = 0;
      const sleeps: number[] = [];
      const res = await retryAgyInvocation(async () => {
        calls += 1;
        if (calls <= failCount) throw new Error('HTTP 503 Service Unavailable');
        return `ok-${calls}`;
      }, { sleep: async (ms) => { sleeps.push(ms); } });
      expect(res).toBe(`ok-${failCount + 1}`);
      expect(calls).toBe(failCount + 1);
      expect(sleeps).toEqual(DEFAULT_AGY_RETRY_DELAYS_MS.slice(0, failCount));
    }

    let exhaustedCalls = 0;
    const exhaustedSleeps: number[] = [];
    await expect(retryAgyInvocation(async () => {
      exhaustedCalls += 1;
      throw new Error(`429 rate limit #${exhaustedCalls}`);
    }, { sleep: async (ms) => { exhaustedSleeps.push(ms); } })).rejects.toThrow('429 rate limit #4');
    expect(exhaustedCalls).toBe(4);
    expect(exhaustedSleeps).toEqual([2_000, 5_000, 10_000]);

    let fastFailCalls = 0;
    const fastFailSleeps: number[] = [];
    await expect(retryAgyInvocation(async () => {
      fastFailCalls += 1;
      throw new Error('401 Unauthorized');
    }, { sleep: async (ms) => { fastFailSleeps.push(ms); } })).rejects.toThrow('401 Unauthorized');
    expect(fastFailCalls).toBe(1);
    expect(fastFailSleeps).toEqual([]);
  });
});
