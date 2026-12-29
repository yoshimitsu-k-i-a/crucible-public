import { tokenizeKnowledgeText } from '../knowledge/knowledge-store.js';
import { sanitizeTextForOrchestrator } from '../../governance/protocol/payload-filter.js';
import { assertSafeSessionId } from './session-attachments.js';
import {
  withStateDb,
  type ChatMemoryEntryRecord,
  type ChatMemoryFtsRow,
} from '../../infrastructure/database/state-db.js';

export const DEFAULT_ROLLING_SUMMARY_MAX_CHARS = 2400;
export const DEFAULT_RAG_CONTEXT_MAX_CHARS = 2000;
export const DEFAULT_RAG_HIT_LIMIT = 4;

const MAX_SNIPPET_CHARS = 420;
const PLACEHOLDER_TEXTS = new Set([
  '*(応答が空です)*',
  '*(中断されました)*',
  '*(コマンドを中断しました)*',
]);

const DECISION_CUE_RE = /(?:結論|決定|方針|制約|前提|合意|却下|採用|非推奨|原則|必須|禁止|\bdecision\b|\bconstraint\b|\binvariant\b|\bagreed\b|\brejected\b|\baccepted\b)/i;
const OPEN_QUESTION_CUE_RE = /(?:未解決|確認事項|ご確認|次のアクション|要検討|保留|ブロッカー|質問|pending|next step|open question|blocker|\?|？)/i;
const ATTACHED_BLOCK_RE = /(?:^|\r?\n\r?\n?)## Attached (?:Files|Visual References)\r?\n[\s\S]*$/;

export interface ChatMemoryMessageInput {
  id: string;
  role: string;
  markdown: string;
  createdAt?: string | undefined;
}

export interface ChatMemorySyncResult {
  sessionId: string;
  entryCount: number;
  summaryChars: number;
  updatedAt: string;
}

export interface ChatMemorySearchHit {
  entryId: string;
  messageId: string;
  turnIndex: number;
  role: 'user' | 'assistant';
  createdAt: string;
  snippet: string;
  score: number;
}

export interface ChatMemorySearchResult {
  sessionId: string;
  query: string;
  hits: ChatMemorySearchHit[];
}

export interface ChatHandoffContextResult {
  sessionId: string;
  rollingSummaryMd: string;
  ragSectionMd: string;
  hitCount: number;
}

function normalizeSingleLine(text: string, maxChars: number): string {
  const collapsed = text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^\s*(?:[-*+]|\d+\.)\s+/gm, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!collapsed || maxChars <= 0) return '';
  if (collapsed.length <= maxChars) return collapsed;
  return `${collapsed.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

function cleanMessageBody(raw: string): string {
  return raw.replace(ATTACHED_BLOCK_RE, '').trim();
}

function clampMarkdownToBudget(markdown: string, maxChars: number): string {
  const trimmed = markdown.trim();
  if (!trimmed || maxChars <= 0) return '';
  if (trimmed.length <= maxChars) return trimmed;
  if (maxChars <= 16) return trimmed.slice(0, maxChars);
  return `${trimmed.slice(0, maxChars - 1).trimEnd()}…`;
}

function filterValidMessages(messages: readonly ChatMemoryMessageInput[]): Array<{
  id: string;
  role: 'user' | 'assistant';
  markdown: string;
  createdAt: string;
  turnIndex: number;
}> {
  const out: Array<{
    id: string;
    role: 'user' | 'assistant';
    markdown: string;
    createdAt: string;
    turnIndex: number;
  }> = [];
  let turnIndex = 0;
  const fallbackNow = new Date().toISOString();
  for (let i = 0; i < messages.length; i += 1) {
    const m = messages[i]!;
    if (m.role !== 'user' && m.role !== 'assistant') continue;
    const body = m.markdown.trim();
    if (!body || PLACEHOLDER_TEXTS.has(body)) continue;
    const id = m.id.trim() || `msg-${i + 1}`;
    if (m.role === 'user') turnIndex += 1;
    const effectiveTurn = Math.max(1, turnIndex);
    out.push({
      id,
      role: m.role,
      markdown: body,
      createdAt: m.createdAt?.trim() || fallbackNow,
      turnIndex: effectiveTurn,
    });
  }
  return out;
}

function pushUniqueBullet(list: string[], seen: Set<string>, bullet: string): void {
  const trimmed = bullet.trim();
  if (!trimmed) return;
  const key = trimmed.toLowerCase();
  if (seen.has(key)) return;
  seen.add(key);
  list.push(trimmed);
}

function extractMatchingLines(text: string, re: RegExp, maxItems: number, maxLineChars: number): string[] {
  const lines = text.split(/\r?\n/);
  const out: string[] = [];
  for (const rawLine of lines) {
    if (out.length >= maxItems) break;
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('```') || trimmed.startsWith('|---') || trimmed.startsWith('<!--')) continue;
    if (/^#{1,6}\s+/.test(trimmed)) continue;
    const isBoldLead = /^\s*(?:[-*+]|\d+\.)?\s*\*\*[^*]{2,40}\*\*/.test(trimmed);
    if (!re.test(trimmed) && !(re === DECISION_CUE_RE && isBoldLead)) continue;
    const cleaned = normalizeSingleLine(trimmed, maxLineChars);
    if (cleaned.length >= 6) out.push(cleaned);
  }
  return out;
}

/**
 * Builds a deterministic, zero-LLM rolling Markdown digest of a chat session.
 * All text is sanitized through `sanitizeTextForOrchestrator` to preserve Coordinator blindness.
 */
export function buildRollingSessionSummary(
  messages: readonly ChatMemoryMessageInput[],
  opts?: { maxChars?: number | undefined },
): string {
  const maxChars = Math.max(200, Math.trunc(opts?.maxChars ?? DEFAULT_ROLLING_SUMMARY_MAX_CHARS));
  const valid = filterValidMessages(messages);
  if (valid.length === 0) return '';

  const userRequests: string[] = [];
  const seenUsers = new Set<string>();
  const decisions: string[] = [];
  const seenDecisions = new Set<string>();
  const openItems: string[] = [];
  const seenOpen = new Set<string>();

  for (const m of valid) {
    const safe = sanitizeTextForOrchestrator(cleanMessageBody(m.markdown));
    if (!safe) continue;
    if (m.role === 'user') {
      const oneLine = normalizeSingleLine(safe, 180);
      if (oneLine) pushUniqueBullet(userRequests, seenUsers, `- [T${m.turnIndex}] ${oneLine}`);
    }
    for (const d of extractMatchingLines(safe, DECISION_CUE_RE, 3, 200)) {
      pushUniqueBullet(decisions, seenDecisions, `- [T${m.turnIndex}/${m.role}] ${d}`);
    }
  }

  // Open questions & pending actions come only from the most recent turns.
  const recentTail = valid.slice(-6);
  for (const m of recentTail) {
    const safe = sanitizeTextForOrchestrator(cleanMessageBody(m.markdown));
    if (!safe) continue;
    for (const q of extractMatchingLines(safe, OPEN_QUESTION_CUE_RE, 2, 180)) {
      pushUniqueBullet(openItems, seenOpen, `- [T${m.turnIndex}/${m.role}] ${q}`);
    }
  }

  // Keep earliest milestone + most recent requests when user list grows long.
  const selectedUsers = userRequests.length <= 6
    ? userRequests
    : [userRequests[0]!, ...userRequests.slice(-5)];
  const selectedDecisions = decisions.slice(-8);
  const selectedOpen = openItems.slice(-4);

  const sections: string[] = [];
  if (selectedUsers.length > 0) {
    sections.push(`### User Goals & Requests\n${selectedUsers.join('\n')}`);
  }
  if (selectedDecisions.length > 0) {
    sections.push(`### Key Decisions, Conclusions & Constraints\n${selectedDecisions.join('\n')}`);
  }
  if (selectedOpen.length > 0) {
    sections.push(`### Open Questions & Pending Actions\n${selectedOpen.join('\n')}`);
  }
  return clampMarkdownToBudget(sections.join('\n\n'), maxChars);
}

/** Syncs a session's user/assistant turns into SQLite FTS5 memory and updates its rolling summary. */
export function syncChatSessionMemory(
  repoRoot: string,
  input: {
    sessionId: string;
    messages: readonly ChatMemoryMessageInput[];
    maxSummaryChars?: number | undefined;
  },
): ChatMemorySyncResult {
  const sessionId = assertSafeSessionId(input.sessionId);
  const valid = filterValidMessages(input.messages);
  const entries: ChatMemoryEntryRecord[] = [];
  const ftsRows: ChatMemoryFtsRow[] = [];

  for (const m of valid) {
    const rawText = cleanMessageBody(m.markdown);
    if (!rawText) continue;
    const sanitizedText = sanitizeTextForOrchestrator(rawText);
    const entryId = `${sessionId}:${m.id}`;
    entries.push({
      entryId,
      sessionId,
      messageId: m.id,
      turnIndex: m.turnIndex,
      role: m.role,
      rawText,
      sanitizedText,
      createdAt: m.createdAt,
    });
    const tokens = tokenizeKnowledgeText(sanitizedText).join(' ');
    if (tokens) {
      ftsRows.push({
        entryId,
        sessionId,
        role: m.role,
        turnIndex: m.turnIndex,
        tokens,
      });
    }
  }

  const summaryMd = buildRollingSessionSummary(input.messages, {
    ...(input.maxSummaryChars !== undefined ? { maxChars: input.maxSummaryChars } : {}),
  });
  const updatedAt = new Date().toISOString();
  const lastMessageId = entries.length > 0 ? entries[entries.length - 1]!.messageId : null;

  withStateDb(repoRoot, (db) => {
    db.replaceSessionChatMemory(sessionId, entries, ftsRows);
    db.upsertChatSessionSummary({
      sessionId,
      summaryMd,
      messageCount: entries.length,
      lastMessageId,
      updatedAt,
    });
  });

  return {
    sessionId,
    entryCount: entries.length,
    summaryChars: summaryMd.length,
    updatedAt,
  };
}

function extractBestSnippet(text: string, queryTokens: readonly string[], maxChars = MAX_SNIPPET_CHARS): string {
  const normalized = text.trim();
  if (!normalized) return '';
  if (normalized.length <= maxChars) return normalized.replace(/\s+/g, ' ').trim();

  const lines = normalized.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const querySet = new Set(queryTokens);
  let bestIdx = 0;
  let bestScore = -1;
  for (let i = 0; i < lines.length; i += 1) {
    const lineTokens = tokenizeKnowledgeText(lines[i]!);
    let score = 0;
    for (const t of lineTokens) {
      if (querySet.has(t)) score += 1;
    }
    if (score > bestScore) {
      bestScore = score;
      bestIdx = i;
    }
  }
  const windowLines = lines.slice(bestIdx, bestIdx + 3).join(' ');
  const candidate = windowLines || normalized.replace(/\s+/g, ' ');
  return clampMarkdownToBudget(candidate.replace(/\s+/g, ' ').trim(), maxChars);
}

/** Searches earlier turns of a single chat session using SQLite FTS5 with token-overlap fallback. */
export function searchChatSessionMemory(
  repoRoot: string,
  params: {
    sessionId: string;
    query: string;
    limit?: number | undefined;
    excludeMessageIds?: readonly string[] | undefined;
    coordinatorMode?: boolean | undefined;
  },
): ChatMemorySearchResult {
  const sessionId = assertSafeSessionId(params.sessionId);
  const query = params.query.trim();
  const limit = Math.max(1, Math.min(10, Math.trunc(params.limit ?? DEFAULT_RAG_HIT_LIMIT)));
  if (!query) return { sessionId, query, hits: [] };

  const queryTokens = tokenizeKnowledgeText(query);
  if (queryTokens.length === 0) return { sessionId, query, hits: [] };

  const excludeSet = new Set((params.excludeMessageIds ?? []).map((id) => id.trim()).filter(Boolean));
  const useSanitized = params.coordinatorMode !== false;

  const { entries, ftsHits } = withStateDb(repoRoot, (db) => {
    const allEntries = db.listChatMemoryEntries(sessionId);
    const rawFts = db.hasChatMemoryFts()
      ? db.searchChatMemoryFts(sessionId, queryTokens, { limit: Math.min(100, limit + excludeSet.size + 4) })
      : [];
    return { entries: allEntries, ftsHits: rawFts };
  }, { readonly: true });

  if (entries.length === 0) return { sessionId, query, hits: [] };

  const entryMap = new Map<string, ChatMemoryEntryRecord>();
  for (const e of entries) entryMap.set(e.entryId, e);

  const hits: ChatMemorySearchHit[] = [];
  const added = new Set<string>();

  for (const fts of ftsHits) {
    if (hits.length >= limit) break;
    const entry = entryMap.get(fts.entryId);
    if (!entry || entry.sessionId !== sessionId) continue;
    if (excludeSet.has(entry.messageId) || added.has(entry.entryId)) continue;
    const text = useSanitized ? entry.sanitizedText : entry.rawText;
    added.add(entry.entryId);
    hits.push({
      entryId: entry.entryId,
      messageId: entry.messageId,
      turnIndex: entry.turnIndex,
      role: entry.role,
      createdAt: entry.createdAt,
      snippet: extractBestSnippet(text, queryTokens),
      score: Number((-fts.rank).toFixed(4)),
    });
  }

  // Fallback token-overlap scoring when FTS is unavailable or yielded zero hits.
  if (hits.length === 0) {
    const querySet = new Set(queryTokens);
    const scored: Array<{ entry: ChatMemoryEntryRecord; score: number }> = [];
    for (const entry of entries) {
      if (excludeSet.has(entry.messageId)) continue;
      const entryTokens = tokenizeKnowledgeText(entry.sanitizedText);
      let overlap = 0;
      for (const t of entryTokens) {
        if (querySet.has(t)) overlap += 1;
      }
      if (overlap > 0) scored.push({ entry, score: overlap });
    }
    scored.sort((a, b) => (b.score !== a.score ? b.score - a.score : b.entry.turnIndex - a.entry.turnIndex));
    for (const item of scored.slice(0, limit)) {
      const text = useSanitized ? item.entry.sanitizedText : item.entry.rawText;
      hits.push({
        entryId: item.entry.entryId,
        messageId: item.entry.messageId,
        turnIndex: item.entry.turnIndex,
        role: item.entry.role,
        createdAt: item.entry.createdAt,
        snippet: extractBestSnippet(text, queryTokens),
        score: item.score,
      });
    }
  }

  return { sessionId, query, hits };
}

/** Retrieves rolling summary + query-relevant earlier dialogue RAG snippets for post-rotation handoff. */
export function buildChatHandoffContext(
  repoRoot: string,
  params: {
    sessionId: string;
    query: string;
    excludeMessageIds?: readonly string[] | undefined;
    coordinatorMode?: boolean | undefined;
    maxSummaryChars?: number | undefined;
    maxRagChars?: number | undefined;
    ragLimit?: number | undefined;
  },
): ChatHandoffContextResult {
  const sessionId = assertSafeSessionId(params.sessionId);
  const maxSummaryChars = Math.max(200, Math.trunc(params.maxSummaryChars ?? DEFAULT_ROLLING_SUMMARY_MAX_CHARS));
  const maxRagChars = Math.max(200, Math.trunc(params.maxRagChars ?? DEFAULT_RAG_CONTEXT_MAX_CHARS));
  const ragLimit = Math.max(1, Math.min(10, Math.trunc(params.ragLimit ?? DEFAULT_RAG_HIT_LIMIT)));

  const summary = withStateDb(repoRoot, (db) => db.getChatSessionSummary(sessionId), { readonly: true });
  const rollingSummaryMd = summary ? clampMarkdownToBudget(summary.summaryMd, maxSummaryChars) : '';

  const searchRes = params.query.trim()
    ? searchChatSessionMemory(repoRoot, {
        sessionId,
        query: params.query,
        limit: ragLimit,
        ...(params.excludeMessageIds ? { excludeMessageIds: params.excludeMessageIds } : {}),
        ...(params.coordinatorMode !== undefined ? { coordinatorMode: params.coordinatorMode } : {}),
      })
    : { sessionId, query: '', hits: [] };

  const ragLines: string[] = [];
  let budget = maxRagChars;
  for (const hit of searchRes.hits) {
    const line = `- [Turn ${hit.turnIndex} / ${hit.role}] ${hit.snippet}`;
    if (line.length > budget && ragLines.length > 0) break;
    ragLines.push(clampMarkdownToBudget(line, budget));
    budget -= Math.min(line.length + 1, budget);
    if (budget <= 0) break;
  }

  return {
    sessionId,
    rollingSummaryMd,
    ragSectionMd: ragLines.join('\n'),
    hitCount: ragLines.length,
  };
}

/** Deletes persisted chat memory entries, FTS rows, and rolling summary for a session. */
export function deleteChatSessionMemory(repoRoot: string, sessionId: string): void {
  const safeId = assertSafeSessionId(sessionId);
  withStateDb(repoRoot, (db) => {
    db.deleteChatMemoryForSession(safeId);
  });
}
