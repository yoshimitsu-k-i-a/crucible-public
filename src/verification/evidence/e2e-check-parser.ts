import type { E2eCheckItem } from '../../types.js';

const CHECK_ITEM_PATTERN = /^\s*-\s+(?:\[(blocking|advisory)\]\s+)?`([A-Za-z0-9][A-Za-z0-9._-]{0,79})`\s*\|\s*(.+)$/i;

/** Parses a single 1-line binary check bullet (`- [blocking|advisory] \`ID\` | criterion [| evidence: hint]`). */
export function parseE2eCheckLine(line: string): E2eCheckItem | null {
  const itemMatch = CHECK_ITEM_PATTERN.exec(line);
  if (!itemMatch) return null;

  const levelTag = itemMatch[1]?.toLowerCase();
  const id = itemMatch[2]!;
  const rest = itemMatch[3]!.trim();
  const evMatch = /^(.*)\|\s*evidence:\s*(.*)$/i.exec(rest);
  const criterion = (evMatch ? evMatch[1]! : rest).trim();
  if (!criterion) return null;

  const evidenceHint = evMatch ? evMatch[2]!.trim().replace(/^`+|`+$/g, '').trim() : '';
  return {
    id,
    criterion,
    blocking: levelTag !== 'advisory',
    ...(evidenceHint ? { evidenceHint } : {}),
  };
}

/** Parses structured binary checklist items (`- [blocking|advisory] \`ID\` | criterion [| evidence: hint]`) under E2E headings. */
export function parseSpecE2eChecks(specContent: string): E2eCheckItem[] {
  const checks: E2eCheckItem[] = [];
  const seenIds = new Set<string>();
  let activeHeadingLevel: 2 | 3 | null = null;
  let inFence = false;

  for (const line of specContent.split(/\r?\n/)) {
    if (/^\s*(?:```|~~~)/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;

    const headingMatch = /^(#{1,6})\s+(.*)$/.exec(line);
    if (headingMatch) {
      const level = headingMatch[1]!.length;
      if (activeHeadingLevel !== null && level <= activeHeadingLevel) {
        activeHeadingLevel = null;
      }
      if ((level === 2 || level === 3) && /\bE2E\b/i.test(headingMatch[2]!)) {
        activeHeadingLevel = level;
      }
      continue;
    }

    if (activeHeadingLevel === null) continue;
    const item = parseE2eCheckLine(line);
    if (!item) continue;
    if (seenIds.has(item.id)) {
      throw new Error(`Duplicate E2E check ID in specification: "${item.id}".`);
    }
    seenIds.add(item.id);
    checks.push(item);
  }

  return checks;
}
