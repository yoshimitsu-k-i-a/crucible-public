import { assertSafeSlug } from '../../config.js';

/** Deterministically maps a chat session ID to its dedicated `chat-<id>` worktree slug. */
export function deriveChatWorktreeSlug(sessionId: string): string {
  const cleaned = sessionId
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (!cleaned) {
    throw new Error(`Invalid chat session ID for worktree slug: "${sessionId}".`);
  }
  const prefixed = cleaned.startsWith('chat-') ? cleaned : `chat-${cleaned}`;
  return assertSafeSlug(prefixed, 'chatWorktreeSlug');
}
