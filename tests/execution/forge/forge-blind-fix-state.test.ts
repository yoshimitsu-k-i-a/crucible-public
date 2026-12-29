import { expect, it } from 'vitest';
import {
  invalidateVerificationForHead,
  resolveBlindFixExceptionState,
  resolvePostFixVerifyExceptionState,
} from '../../../src/execution/forge/forge-blind-fix-state.js';
import type { VerificationResult } from '../../../src/types.js';

function prior(): VerificationResult {
  return {
    targetDir: '.', passed: true, productionFiles: 1, productionLines: 10, maxProductionLines: 0,
    steps: [{ step: 'typecheck', passed: true, durationMs: 1, detail: '' }],
    contractHash: 'contract',
    gateReceipt: {
      schemaVersion: 'crucible-receipt-v1', baseSha: 'base', candidateSha: 'before',
      contractHash: 'contract', verifyConfigHash: 'config', surfaceHash: 'surface',
      governanceApplied: true, writeGuardMode: 'strict', writeGuardEnabled: true,
      e2eStatus: 'passed', semanticContractStatus: 'passed', verifiedAt: '2026-12-29T00:00:00Z',
    },
    testHygiene: {
      mode: 'advisory', netAddedTestLines: 1, touchedTestFiles: ['sample.test.ts'],
      newTestFiles: [], hasExistingTestSuite: true, mirrorFindings: [], totalMirrorFindings: 0, warnings: [],
    },
    structuralRatchet: {
      mode: 'advisory', enabled: true, passed: true, newCycles: [], hubFindings: [],
      waivedHubFindings: [], durationMs: 1, summary: '',
    },
  };
}

it('retains hygiene and structural reports when invalidating a receipt without mutating the prior evidence', () => {
  const before = prior();
  const result = invalidateVerificationForHead(before, 'head moved');
  expect(result.passed).toBe(false);
  expect(result.testHygiene).toEqual(before.testHygiene);
  expect(result.structuralRatchet).toEqual(before.structuralRatchet);
  expect(result).not.toHaveProperty('testQuality');
  expect(result).not.toHaveProperty('structureChecks');
  expect(result).not.toHaveProperty('contractHash');
  expect(result).not.toHaveProperty('gateReceipt');
  expect(result.steps.at(-1)).toMatchObject({ passed: false, detail: 'head moved' });
  expect(before).toEqual(prior());
});

const failure = {
  preFixSha: 'before', exitReason: 'crash', errorMessage: 'interrupted',
  attempt: 1, maxReviewFixes: 2, logRelPath: 'worker.log',
} as const;

it.each(['before', 'after', null])('handles a failed repair with probed HEAD %s', probedHeadSha => {
  const unchanged = probedHeadSha === failure.preFixSha;
  const result = resolveBlindFixExceptionState({ ...failure, probedHeadSha, prevVerification: prior() });
  expect(result).toMatchObject({
    persistedHeadSha: probedHeadSha, verifyPassed: unchanged, shouldClearArtifacts: !unchanged,
  });
  if (unchanged) expect(result.verification).toEqual(prior());
  else expect(result.verification).not.toHaveProperty('gateReceipt');
});

it.each(['before', 'after', null])('invalidates an interrupted recheck even at HEAD %s', postFixSha => {
  const result = resolvePostFixVerifyExceptionState({ ...failure, postFixSha, prevVerification: prior() });
  expect(result).toMatchObject({ persistedHeadSha: postFixSha, verifyPassed: false });
  expect(result.verification).not.toHaveProperty('gateReceipt');
  expect(result.verification.passed).toBe(false);
});
