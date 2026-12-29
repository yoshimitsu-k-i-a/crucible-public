import { expect, it } from 'vitest';
import { matchesVerification } from '../../../src/verification/evidence/verification-selection.js';

it('retains mixed changes, promoted checks and unknown scope', () => {
  const cmd = { name: 'unit', command: 'test', whenChanged: ['src/**'], skipWhenOnly: ['src/feature.ts'] };
  const files = ['src/feature.ts'];
  expect(matchesVerification(cmd, files)).toBe(false);
  expect(matchesVerification(cmd, [...files, 'shared.ts'])).toBe(true);
  expect(matchesVerification(cmd, files, true)).toBe(true);
  expect(matchesVerification(cmd)).toBe(true);
  expect(matchesVerification({ ...cmd, name: 'build' }, files)).toBe(true);
});
