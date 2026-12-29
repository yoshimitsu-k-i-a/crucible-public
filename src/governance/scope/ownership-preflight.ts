import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { globToRegExp } from '../../config.js';
import type { CrucibleConfig, SpecLintIssue } from '../../types.js';
import { matchesVerification } from '../../verification/evidence/verification-selection.js';

export const UNOWNED_NEW_TARGET = 'UNOWNED_NEW_TARGET';

/** Mirror the management ratchet's subsystem globs, not the broader ontology write grants.
 * Existing files count toward the baseline already. Wildcards do not declare a creation. */
export function ownershipPreflight(
  root: string,
  files: readonly string[],
  config: Pick<CrucibleConfig, 'subsystems' | 'verifyCommands'>,
): SpecLintIssue[] {
  if (!files.length || !config.subsystems?.length || !config.verifyCommands?.some(cmd =>
    cmd.name === 'management-boundaries' && /(?:^|\s)--ratchet(?:\s|$)/.test(cmd.command) &&
    matchesVerification(cmd, files))) return [];

  const owners = config.subsystems.flatMap(s => s.globs.map(globToRegExp));
  const issues: SpecLintIssue[] = [];
  for (const file of new Set(files)) {
    if (/[?*]/.test(file) || owners.some(re => re.test(file)) || existsSync(join(root, file))) continue;
    issues.push({
      severity: 'error', code: UNOWNED_NEW_TARGET,
      message: `"${file}" has no owner. Register it in subsystems[].globs before running the worker (management-boundaries --ratchet).`,
    });
  }
  return issues;
}
