import { chatReviewScope } from './chat-review-scope.js';
export { chatReviewScope };
import { join } from 'node:path';
import type { runBlindTrial } from '../../verification/blind/blind-engine.js';
import { deriveChatWorktreeSlug } from './chat-worktree-id.js';
import { loadConfig } from '../../config.js';
import { assertSafeSessionId } from '../../intelligence/context/session-attachments.js';
import {
  assertChatSessionTaskAccess, assertSafeContainedSpecPath, CHAT_SESSION_ENV_VAR,
  getBranchName, getWorktreePath, resolveDefaultBaseRef, runGit,
} from './worktree.js';

/** Review all committed chat changes against the intended merge base, independent of earlier batch boundaries. */
export async function chatReviewInput(
  repoRoot: string, sessionId: string, env: NodeJS.ProcessEnv, baseRef?: string,
): Promise<Parameters<typeof runBlindTrial>[0]> {
  assertSafeSessionId(sessionId);
  const caller = env[CHAT_SESSION_ENV_VAR]?.trim();
  if (caller && caller !== sessionId) throw new Error('Cannot review a different chat session.');
  const slug = deriveChatWorktreeSlug(sessionId);
  assertChatSessionTaskAccess({ repoRoot, slug, command: 'chat-wt review', env });
  const worktree = getWorktreePath(repoRoot, slug);
  if (assertSafeContainedSpecPath(repoRoot, join(worktree, '.git')) !== 'ok' ||
      await runGit(worktree, ['rev-parse', '--abbrev-ref', 'HEAD']) !== getBranchName(slug)) {
    throw new Error(`Expected chat worktree on branch "${getBranchName(slug)}".`);
  }
  const base = baseRef?.trim() || await resolveDefaultBaseRef(repoRoot);
  if (base.startsWith('-')) throw new Error('Invalid chat review base.');
  const { spec, scopeHash } = chatReviewScope(repoRoot, sessionId);
  return {
    repoRoot, slug, env, config: loadConfig(repoRoot, env), chatSessionId: sessionId, chatReview: { sessionId, scopeHash },
    spanStage: 'review_product', mode: 'audit', noCache: true, baseRefOverride: base, specContentOverride: spec,
  };
}
