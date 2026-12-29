import { globToRegExp } from '../../config.js';
import type { VerifyCommandConfig } from '../../types.js';

export function matchesVerification(cmd: VerifyCommandConfig, files?: readonly string[], promoted = false): boolean {
  if (!cmd.whenChanged?.length || !files) return true;
  const paths = files.map(f => f.replace(/\\/g, '/').replace(/^(?:\.\/)+/, ''));
  const triggers = cmd.whenChanged.map(globToRegExp);
  if (!paths.some(f => triggers.some(re => re.test(f)))) return false;
  if (promoted || !cmd.skipWhenOnly?.length || cmd.name === 'build') return true;
  const exclusions = cmd.skipWhenOnly.map(globToRegExp);
  return !paths.every(f => exclusions.some(re => re.test(f)));
}
