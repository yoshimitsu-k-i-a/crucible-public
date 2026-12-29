import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  parseSlashCommand,
  SLASH_HELP_MARKDOWN,
  validateSuggestedSlashCommand,
} from '../../../vscode-extension/src/chat/chat-runner.js';
import { buildConsultationPrompt, createSession, renameSession } from '../../../vscode-extension/src/chat/chat-store.js';
import { buildChatWebviewHtml } from '../../../vscode-extension/src/chat/chat-view-html.js';
import { cleanupTempDirs } from '../../helpers/git-repo-fixture.js';

const RETIRED_TIER3_COMMANDS = ['/summary', '/health', '/hotspots', '/metrics', '/subsystems', '/view', '/plan', '/kb'] as const;
const ACTIVE_COMMANDS = ['/help', '/compact', '/model', '/overview', '/cost', '/knowledge', '/diagnose', '/stats', '/verify', '/run', '/review', '/merge', '/abort', '/cancel', '/revert', '/queue'] as const;
const FORBIDDEN_ANTIGRAVITY_CMDS = ['/goal', '/schedule', '/browser', '/grill-me', '/teamwork', '/learn', '/boost'] as const;

const tempDirs: string[] = [];
const makeTempDir = (prefix: string): string => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(d);
  return d;
};

afterAll(() => cleanupTempDirs(tempDirs));

describe('Tier 3 slash command consolidation parity', () => {
  it.each([
    '/summary',
    '/health',
    '/hotspots src/cli.ts',
    '/metrics --since-days 7',
    '/subsystems --stale-only',
    '/view hotspots',
    '/plan my-task',
    '/kb list',
  ])('rejects retired slash command %j as unknown and un-suggestible', (input) => {
    expect(parseSlashCommand(input)).toMatchObject({ kind: 'unknown' });
    expect(validateSuggestedSlashCommand(input)).toBeNull();
  });

  it('keeps active commands synchronized across Webview SLASH_CMDS, help text, and prompt allowlist', () => {
    const html = buildChatWebviewHtml('nonce-tier3-parity');
    const scriptMatch = /<script nonce="nonce-tier3-parity">([\s\S]*?)<\/script>/.exec(html);
    expect(scriptMatch?.[1]).toBeTruthy();
    expect(() => new Function(scriptMatch![1]!)).not.toThrow();

    const repo = makeTempDir('crucible-tier3-parity-');
    const sess = renameSession(repo, createSession(repo, 'Parity').id, 'Parity');
    const prompt = buildConsultationPrompt(repo, sess, 'Check status', true);

    for (const cmd of RETIRED_TIER3_COMMANDS) {
      expect(html).not.toContain(`cmd: '${cmd}'`);
      expect(SLASH_HELP_MARKDOWN).not.toContain(`\`${cmd}`);
      expect(prompt).not.toContain(`\`${cmd}\``);
    }
    for (const cmd of ACTIVE_COMMANDS) {
      expect(prompt).toContain(cmd);
    }
    for (const forbidden of FORBIDDEN_ANTIGRAVITY_CMDS) {
      expect(prompt).toContain(forbidden);
    }
  });
});
