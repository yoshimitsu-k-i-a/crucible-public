import * as fs from 'node:fs';
import * as path from 'node:path';
import ts from 'typescript';
import { parseSpecForPlan } from '../../intelligence/indexing/code-index-spec.js';
import { assertSafeRelPath, globToRegExp } from '../../config.js';
import type { OracleAuthorizedTestAction, OracleIntegrityReport, OracleIntegritySignal, OracleIntegrityTriggerKind, OracleTestRefactoringIntent } from '../../types.js';
import { runGit, runGitRaw } from '../../execution/worktree/git-client.js';

export type TestAssertionStrictness = 'strict-eq' | 'strict-other' | 'loose' | 'weak';
export type TestComparisonOp = 'eq' | 'strict-lt' | 'non-strict-le' | 'strict-gt' | 'non-strict-ge';
export interface TestAstBlock {
  kind: string;
  title: string;
  startLine: number;
  endLine: number;
  depth: number;
  assertions: number;
  isSuite: boolean;
  isSkipped: boolean;
  isOnly: boolean;
  isTodo: boolean;
  hasCompleteBody: boolean;
}
export interface TestAstAssertion {
  line: number;
  kind: 'expect' | 'assert';
  matcher: string;
  negated: boolean;
  subject: string;
  argsText: string;
  strictness: TestAssertionStrictness;
  comparisonOp?: TestComparisonOp;
  isTautology: boolean;
}
export interface TestAstFlaggedBlock { line: number; title: string; kind: string; }
export interface TestAstNumericBound { kind: 'upper' | 'lower' | 'precision'; subject: string; value: number; line: number; }
export interface TestFileAstInventory {
  totalLines: number;
  blocks: TestAstBlock[];
  assertions: TestAstAssertion[];
  matcherHistogram: Record<string, number>;
  totalAssertions: number;
  skippedTests: TestAstFlaggedBlock[];
  onlyTests: TestAstFlaggedBlock[];
  todoTests: TestAstFlaggedBlock[];
  assertionFreeTestBlocks: TestAstFlaggedBlock[];
  numericBounds: TestAstNumericBound[];
}

export interface DiffLineEntry { line: number; text: string; }
export interface DiffChangeBlock { removed: DiffLineEntry[]; added: DiffLineEntry[]; }
export interface FileDiffHunks { filePath: string; blocks: DiffChangeBlock[]; }
export interface ExplicitCoverageWaiver {
  kind: 'executable-replacement' | 'blind-review';
  reference: string;
  line: number;
}
interface TestCaseScanResult { count: number; names: Set<string>; }
interface ComparisonShape { subject: string; op: 'eq' | 'strict-lt' | 'non-strict-le' | 'strict-gt' | 'non-strict-ge' | 'assert-in-range' | 'assert-not-null' | 'approx' | 'defined-truthy'; }
interface NumericBound { kind: 'upper' | 'lower' | 'precision'; subject: string; value: number; }
interface BooleanDefaultEntry { ident: string; value: boolean; line: number; }

const TEST_FILE_DIR_OR_EXT_RE = /(?:^|\/)(?:tests?|__tests__)\/|\.(?:test|spec)\.[a-z0-9]+$|(?:^|\/)test_[^/]+\.(?:gd|py)$|(?:^|[\/_-])tests?\.[a-z0-9]+$/i;
const TEST_FILE_PASCAL_RE = /Tests?\.[a-z0-9]+$/;
const DOCS_OR_SPECS_DIR_RE = /(?:^|\/)(?:docs?|specs?)\//i;
const NON_CODE_DOC_EXT_RE = /\.(?:md|txt|lock)$/i;
const SETTINGS_CONFIG_FILE_RE = /(?:settings|options|config|defaults?|flags?|feature[-_]?flags?)\.[a-z0-9]+$|(?:^|\/)(?:settings|options|config|defaults?)\//i;
const DIFF_BATCH_SIZE = 32;
const REFACTORING_TAG_RE = /\(\s*(consolidate|retire|migrate-to-semantic)\s*\)/gi;
const TARGET_SCOPE_HEADING_RE = /\btarget\s+scope\b/i;
const FORBIDDEN_LABELS = '(?:out\\s+of\\s+scope|forbidden(?:\\s+(?:files|paths|targets|globs|edits))?|strictly\\s+forbidden(?:\\s+(?:files|paths|targets|globs|edits))?|do\\s+not\\s+(?:modify|edit|touch)|変更禁止|編集禁止|変更対象外|編集対象外|スコープ外)';
const FORBIDDEN_SECTION_RE = new RegExp(`^${FORBIDDEN_LABELS}`, 'i');
const FORBIDDEN_LABEL_RE = new RegExp(`^(?:(?:[-*]|\\d+[.)])\\s*)?(?:\\*\\*${FORBIDDEN_LABELS}(?:[:：]\\*\\*|\\*\\*\\s*(?:[:：]|$))|${FORBIDDEN_LABELS}\\s*(?:[:：]|$))`, 'i');
const INLINE_FORBIDDEN_RE = /\b(?:out\s+of\s+scope|strictly\s+forbidden|(?:do\s+not|don['’]t|must\s+not|never)\s+(?:modify|edit|touch|alter))\b/i;
const CLI_CMD_RE = /^(?:crucible|npm|npx|node|git|vitest|tsc|dotnet|python|pytest|go|cargo)(?:\s|$)/i;
const DESC_SEPARATOR_RE = /\s+[—–-]\s+|:\s+/;
const FILE_EXT_RE = /\.[a-z0-9]{1,10}$/i;
const REPLACEMENT_CUE_RE = /\b(?:replacement(?:\s+(?:coverage|tests?|assertions?|checks?))?|replaced\s+by|covered\s+by|migrated\s+to|verified\s+by|executable\s+(?:replacement|coverage|tests?)|deterministic\s+(?:replacement|coverage|tests?|assertions?))\b/gi;
const CDP_CUE_RE = /\b(?:cdp|playwright|e2e)\s+(?:assertion|check|test|coverage)s?\b/gi;
const VERIFICATION_SCRIPT_PATH_RE = /^(?:scripts\/[^\s]+\.(?:[cm]?js|[cm]?ts|py|ps1|sh)|(?:[^/\s]+\/)*[^/\s]+\.(?:e2e|spec|test)\.[a-z0-9]+|(?:[^/\s]+\/)*[^/\s]+\.mjs)$/i;
const CUE_NEGATION_BEFORE_RE = /(?:^|[\s,;:(\[])(?:no|not|without|none|never|skip(?:ped|ping)?|omit(?:ted|ting)?|lacks?|missing|do\s+not|don['’]t)(?:\s+(?:explicit|executable|deterministic|named|valid|required|new|a|an|the))*\s*$/i;
const NAMED_ASSERTION_AFTER_RE = /^(?:\s+(?:in|named|called|for|via|on))?\s*(?:`([^`\r\n]+)`|"([^"\r\n]+)"|'([^'\r\n]+)'|[:：]\s*([a-z0-9_./#-][a-z0-9_./#:\s-]{0,80}?)(?=[,;.|)]|$))/i;
const GENERIC_PLACEHOLDER_REF_RE = /^(?:tbd|todo|n\/?a|none|later|pending|unknown|wip|placeholder|\.{2,})$/i;
const BLIND_TERM_SRC = '(?<!color[- ])(?<![a-z0-9_-])`?blind`?(?:[- ]review)?(?![- ]spot)(?![a-z0-9_-])';
const BLIND_OBLIGATION_FORWARD_RE = new RegExp(`\\b(?:independent|explicit|mandatory|required|requires?|escalat(?:e|ed|ing)\\s+to|verified\\s+by|covered\\s+by|gated\\s+by|obligation(?:\\s+(?:for|to))?)\\b[^.;\\n]{0,60}${BLIND_TERM_SRC}`, 'i');
const BLIND_OBLIGATION_BACKWARD_RE = new RegExp(`${BLIND_TERM_SRC}[^.;\\n]{0,40}\\b(?:obligation|required|mandatory|gate|review\\s+required)\\b`, 'i');
const CRUCIBLE_BLIND_RE = /\bcrucible\s+blind\b/i;
const BLIND_NEGATION_BEFORE_RE = /\b(?:no|not|without|skip(?:ped|ping)?|omit(?:ted|ting)?|optional|exempt\s+from|do\s+not|don['’]t|never|avoid|disable(?:d)?)\b[^.;\n]{0,40}(?:`?blind`?(?:[- ]review)?|crucible\s+blind)/i;
const BLIND_NEGATION_AFTER_RE = /\b(?:`?blind`?(?:[- ]review)?|crucible\s+blind)\b[^.;\n]{0,30}\b(?:is\s+optional|not\s+required|optional|skipped?|omitted|disabled?|exempt|n\/?a|none)\b/i;
const BARE_WAIVER_TOKENS = new Set(['blind', 'blind-review', 'consolidate', 'retire', 'migrate-to-semantic']);

const normalizeRelPath = (raw: string): string => raw.trim().replace(/\\/g, '/').replace(/^(?:\.\/)+/, '').replace(/^\/+/, '');
const maskBackticks = (line: string): string => line.replace(/``(?:[^`\r\n]|`(?!`))+``|`[^`\r\n]+`/g, (m) => ' '.repeat(m.length));
const expandSimpleBraceGlobs = (token: string): string[] => {
  const m = /^([^{}]*)\{([^{}]+)\}([^{}]*)$/.exec(token);
  return m ? m[2]!.split(',').map((part) => `${m[1]}${part.trim()}${m[3]}`).filter(Boolean) : [token];
};
const normalizeDirectiveTarget = (raw: string): string | null => {
  let p = raw.trim().replace(/^['"`(\[<（【「『、。]+|[)'"`\]>,:;）】」』、。]+$/g, '');
  if (!p || p.includes('<') || p.includes('>') || /^(?:https?:\/\/|res:\/\/)/i.test(p)) return null;
  p = normalizeRelPath(p).replace(/\.+$/, '');
  if (!p || p.toLowerCase().startsWith('.crucible-runtime/') || /(?:^|\/)\.\.(?:\/|$)/.test(p)) return null;
  if (/^[?*]+$/.test(p) || /^[\d./]+$/.test(p) || /^[A-Za-z_][A-Za-z0-9_]*\?$/.test(p)) return null;
  if (!(p.includes('/') || p.includes('*') || p.includes('?') || FILE_EXT_RE.test(p))) return null;
  return p.endsWith('/') ? `${p}**` : p;
};
const extractDirectivePaths = (segment: string): string[] => {
  const rawTokens: string[] = [];
  for (const m of segment.matchAll(/`([^`\r\n]+)`/g)) {
    const inner = m[1]!.trim();
    if (inner && !CLI_CMD_RE.test(inner)) rawTokens.push(...inner.split(/\s+/));
  }
  const plain = segment.replace(/`[^`\r\n]+`/g, ' ');
  for (const m of plain.matchAll(/(?:^|[\s(,（【「『、。])([A-Za-z0-9_.*?-]+(?:\/[A-Za-z0-9_.{}*?-]*)+|[A-Za-z0-9_.*?-]*[*?][A-Za-z0-9_.{}*?-]*|[A-Za-z0-9_.-]+\.[A-Za-z0-9]+)(?=\.*(?:$|[\s),:;）】」』、。]))/g)) {
    rawTokens.push(m[1]!);
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (const tok of rawTokens) {
    for (const expanded of expandSimpleBraceGlobs(tok)) {
      const norm = normalizeDirectiveTarget(expanded);
      if (norm && !seen.has(norm.toLowerCase())) { seen.add(norm.toLowerCase()); out.push(norm); }
    }
  }
  return out;
};
const unquoteGitPath = (raw: string): string => {
  const t = raw.trim();
  return t.startsWith('"') && t.endsWith('"') && t.length >= 2 ? t.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\') : t;
};
const stripDiffPrefix = (raw: string): string => {
  const u = unquoteGitPath(raw);
  if (u === '/dev/null') return '/dev/null';
  return u.startsWith('a/') || u.startsWith('b/') ? normalizeRelPath(u.slice(2)) : normalizeRelPath(u);
};

export function isOracleTestFile(filePath: string): boolean {
  const norm = normalizeRelPath(filePath);
  return Boolean(norm) && (TEST_FILE_DIR_OR_EXT_RE.test(norm) || TEST_FILE_PASCAL_RE.test(norm));
}

/** Parses inline `(consolidate)`, `(retire)`, and `(migrate-to-semantic)` directives from spec `## Target Scope`. */
export function parseSpecTestRefactoringDirectives(specMarkdown: string): OracleAuthorizedTestAction[] {
  const actions: OracleAuthorizedTestAction[] = [];
  const seen = new Set<string>();
  const rawLines = specMarkdown.split(/\r?\n/);
  let activeFence: { char: '`' | '~'; len: number } | null = null;
  let inTargetScope = false;
  let inForbiddenSubHeading = false;
  let subForbiddenIndent: number | null = null;

  for (let i = 0; i < rawLines.length; i += 1) {
    const rawLine = rawLines[i]!;
    if (activeFence) {
      const closeMatch = /^[ \t]{0,3}(`{3,}|~{3,})[ \t]*$/.exec(rawLine);
      if (closeMatch && closeMatch[1]![0] === activeFence.char && closeMatch[1]!.length >= activeFence.len) activeFence = null;
      continue;
    }
    const openMatch = /^[ \t]{0,3}(`{3,}|~{3,})(.*)$/.exec(rawLine);
    if (openMatch) {
      const marker = openMatch[1]!, rest = openMatch[2] ?? '';
      if (marker[0] !== '`' || !rest.includes('`')) {
        activeFence = { char: marker[0] as '`' | '~', len: marker.length };
        continue;
      }
    }

    const trimmed = rawLine.trim();
    const hM = /^(#{1,6})\s+(.+)$/.exec(trimmed);
    if (hM) {
      const level = hM[1]!.length;
      const heading = hM[2]!.trim().replace(/^\d+(?:\.\d+)*[.)]?\s*/, '').replace(/[:：]+\s*$/, '').trim();
      if (level <= 2) {
        inTargetScope = level === 2 && TARGET_SCOPE_HEADING_RE.test(heading);
        inForbiddenSubHeading = false;
        subForbiddenIndent = null;
      } else if (inTargetScope) {
        subForbiddenIndent = null;
        inForbiddenSubHeading = FORBIDDEN_SECTION_RE.test(heading);
      }
      continue;
    }
    if (!inTargetScope || !trimmed) continue;

    const indent = rawLine.length - rawLine.trimStart().length;
    if (subForbiddenIndent !== null && indent <= subForbiddenIndent) subForbiddenIndent = null;

    const masked = maskBackticks(rawLine);
    const maskedTrimmed = masked.trim();
    if (inForbiddenSubHeading) continue;
    if (FORBIDDEN_LABEL_RE.test(trimmed)) {
      const hasListPrefix = /^(?:[-*]|\d+[.)])\s+/.test(trimmed);
      subForbiddenIndent = hasListPrefix ? indent : -1;
      continue;
    }
    if (subForbiddenIndent !== null || INLINE_FORBIDDEN_RE.test(maskedTrimmed)) continue;

    REFACTORING_TAG_RE.lastIndex = 0;
    const tagMatches: Array<{ intent: OracleTestRefactoringIntent; start: number; end: number }> = [];
    let m: RegExpExecArray | null;
    while ((m = REFACTORING_TAG_RE.exec(masked)) !== null) {
      tagMatches.push({ intent: m[1]!.toLowerCase() as OracleTestRefactoringIntent, start: m.index, end: m.index + m[0].length });
    }
    if (tagMatches.length === 0) continue;

    for (let t = 0; t < tagMatches.length; t += 1) {
      const tag = tagMatches[t]!;
      const prevEnd = t === 0 ? 0 : tagMatches[t - 1]!.end;
      const nextStart = t + 1 < tagMatches.length ? tagMatches[t + 1]!.start : rawLine.length;
      const beforeRaw = rawLine.slice(prevEnd, tag.start);
      const beforeMasked = masked.slice(prevEnd, tag.start);
      const sepMatch = DESC_SEPARATOR_RE.exec(beforeMasked);
      let targets = sepMatch ? extractDirectivePaths(beforeRaw.slice(0, sepMatch.index)) : [];
      if (targets.length === 0) targets = extractDirectivePaths(beforeRaw);
      if (targets.length === 0) targets = extractDirectivePaths(rawLine.slice(tag.end, nextStart));
      for (const target of targets) {
        const key = `${target.toLowerCase()}::${tag.intent}`;
        if (seen.has(key)) continue;
        seen.add(key);
        actions.push({ target, isGlob: target.includes('*') || target.includes('?'), intent: tag.intent, line: i + 1 });
      }
    }
  }
  return actions;
}

export function isSettingsOrConfigFile(filePath: string): boolean {
  const norm = normalizeRelPath(filePath);
  if (!norm || isOracleTestFile(norm)) return false;
  if (DOCS_OR_SPECS_DIR_RE.test(norm) || NON_CODE_DOC_EXT_RE.test(norm)) return false;
  return SETTINGS_CONFIG_FILE_RE.test(norm);
}

const isExecutableReplacementTarget = (rawToken: string): boolean => {
  const trimmed = rawToken.trim().replace(/^[("'[]+|[)"'.,;:]+$/g, '');
  if (!trimmed || GENERIC_PLACEHOLDER_REF_RE.test(trimmed)) return false;
  const filePart = trimmed.split(/#|::/)[0]!;
  const normFile = normalizeRelPath(filePart);
  if (!normFile || /[*?]/.test(normFile) || NON_CODE_DOC_EXT_RE.test(normFile)) return false;
  if (isOracleTestFile(normFile)) return true;
  return VERIFICATION_SCRIPT_PATH_RE.test(normFile);
};

const extractNamedReplacementPath = (tail: string): string | null => {
  const btRe = /`([^`\r\n]+)`/g;
  let m: RegExpExecArray | null;
  while ((m = btRe.exec(tail)) !== null) {
    const candidate = m[1]!.trim();
    if (isExecutableReplacementTarget(candidate)) return candidate;
  }
  const bareRe = /(?:^|[\s:;,(\[])([a-z0-9_.-]+(?:\/[a-z0-9_.-]+)+(?:#[a-z0-9_.:-]+|::[a-z0-9_.:-]+)?|[a-z0-9_.-]+\.(?:e2e|spec|test)\.[a-z0-9]+(?:#[a-z0-9_.:-]+|::[a-z0-9_.:-]+)?|[a-z0-9_.-]+\.mjs(?:#[a-z0-9_.:-]+|::[a-z0-9_.:-]+)?)/gi;
  while ((m = bareRe.exec(tail)) !== null) {
    const candidate = m[1]!.trim().replace(/[.,;:)\]]+$/, '');
    if (isExecutableReplacementTarget(candidate)) return candidate;
  }
  return null;
};

/** Parses explicit executable replacement coverage references and independent `blind`-review obligations from a spec. */
export function parseSpecExplicitCoverageWaivers(specMarkdown: string): ExplicitCoverageWaiver[] {
  const waivers: ExplicitCoverageWaiver[] = [];
  const seen = new Set<string>();
  const addWaiver = (kind: ExplicitCoverageWaiver['kind'], reference: string, line: number): void => {
    const key = `${kind}::${reference.toLowerCase()}`;
    if (seen.has(key)) return;
    seen.add(key);
    waivers.push({ kind, reference, line });
  };

  const rawLines = specMarkdown.split(/\r?\n/);
  let activeFence: { char: '`' | '~'; len: number } | null = null;
  let forbiddenHeadingLevel: number | null = null;
  let subForbiddenIndent: number | null = null;

  for (let i = 0; i < rawLines.length; i += 1) {
    const rawLine = rawLines[i]!;
    if (activeFence) {
      const closeMatch = /^[ \t]{0,3}(`{3,}|~{3,})[ \t]*$/.exec(rawLine);
      if (closeMatch && closeMatch[1]![0] === activeFence.char && closeMatch[1]!.length >= activeFence.len) activeFence = null;
      continue;
    }
    const openMatch = /^[ \t]{0,3}(`{3,}|~{3,})(.*)$/.exec(rawLine);
    if (openMatch) {
      const marker = openMatch[1]!, rest = openMatch[2] ?? '';
      if (marker[0] !== '`' || !rest.includes('`')) {
        activeFence = { char: marker[0] as '`' | '~', len: marker.length };
        continue;
      }
    }

    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const hM = /^(#{1,6})\s+(.+)$/.exec(trimmed);
    if (hM) {
      const level = hM[1]!.length;
      const heading = hM[2]!.trim().replace(/^\d+(?:\.\d+)*[.)]?\s*/, '').replace(/[:：]+\s*$/, '').trim();
      if (forbiddenHeadingLevel !== null && level <= forbiddenHeadingLevel) forbiddenHeadingLevel = null;
      if (FORBIDDEN_SECTION_RE.test(heading)) forbiddenHeadingLevel = level;
      subForbiddenIndent = null;
      continue;
    }

    if (forbiddenHeadingLevel !== null) continue;
    const indent = rawLine.length - rawLine.trimStart().length;
    if (subForbiddenIndent !== null && indent <= subForbiddenIndent) subForbiddenIndent = null;
    if (FORBIDDEN_LABEL_RE.test(trimmed)) {
      const hasListPrefix = /^(?:[-*]|\d+[.)])\s+/.test(trimmed);
      subForbiddenIndent = hasListPrefix ? indent : -1;
      continue;
    }
    if (subForbiddenIndent !== null) continue;

    const maskedTrimmed = maskBackticks(rawLine).trim();
    if (INLINE_FORBIDDEN_RE.test(maskedTrimmed)) continue;

    const clauses = rawLine.split(/[;\n]|(?<=[.!?])\s+/);
    for (const clause of clauses) {
      const clauseMasked = maskBackticks(clause);

      REPLACEMENT_CUE_RE.lastIndex = 0;
      let cueMatch: RegExpExecArray | null;
      while ((cueMatch = REPLACEMENT_CUE_RE.exec(clauseMasked)) !== null) {
        if (CUE_NEGATION_BEFORE_RE.test(clauseMasked.slice(0, cueMatch.index))) continue;
        const tail = clause.slice(cueMatch.index + cueMatch[0].length);
        const ref = extractNamedReplacementPath(tail);
        if (ref) addWaiver('executable-replacement', ref, i + 1);
      }

      CDP_CUE_RE.lastIndex = 0;
      while ((cueMatch = CDP_CUE_RE.exec(clauseMasked)) !== null) {
        if (CUE_NEGATION_BEFORE_RE.test(clauseMasked.slice(0, cueMatch.index))) continue;
        const tail = clause.slice(cueMatch.index + cueMatch[0].length);
        const namedMatch = NAMED_ASSERTION_AFTER_RE.exec(tail);
        const rawRef = namedMatch ? (namedMatch[1] ?? namedMatch[2] ?? namedMatch[3] ?? namedMatch[4] ?? '').trim() : '';
        if (rawRef && !GENERIC_PLACEHOLDER_REF_RE.test(rawRef) && !BARE_WAIVER_TOKENS.has(rawRef.toLowerCase())) {
          addWaiver('executable-replacement', rawRef, i + 1);
          continue;
        }
        const pathRef = extractNamedReplacementPath(tail);
        if (pathRef) addWaiver('executable-replacement', pathRef, i + 1);
      }

      const blindNegated = BLIND_NEGATION_BEFORE_RE.test(clause) || BLIND_NEGATION_AFTER_RE.test(clause);
      if (!blindNegated) {
        if (CRUCIBLE_BLIND_RE.test(clause)) {
          addWaiver('blind-review', 'crucible blind', i + 1);
        } else {
          const forward = BLIND_OBLIGATION_FORWARD_RE.exec(clause);
          const backward = forward ? null : BLIND_OBLIGATION_BACKWARD_RE.exec(clause);
          const match = forward ?? backward;
          if (match) addWaiver('blind-review', match[0].trim(), i + 1);
        }
      }
    }
  }
  return waivers;
}

/** Returns true when a spec declares at least one explicit executable replacement or independent `blind`-review waiver. */
export function specHasExplicitCoverageWaiver(specMarkdown: string): boolean {
  return parseSpecExplicitCoverageWaivers(specMarkdown).length > 0;
}

/** Parses unified diff output (`-U0` or `-U3`) into per-file paired removed/added change blocks. */
export function parseUnifiedDiffHunks(unifiedDiff: string): FileDiffHunks[] {
  const files: FileDiffHunks[] = [];
  let currentFile: FileDiffHunks | null = null;
  let currentBlock: DiffChangeBlock | null = null;
  let pendingHeaderOldPath = '', oldLine = 0, newLine = 0, inHunk = false;

  const flushBlock = (): void => {
    if (currentFile && currentBlock && (currentBlock.removed.length > 0 || currentBlock.added.length > 0)) currentFile.blocks.push(currentBlock);
    currentBlock = null;
  };
  const ensureFile = (filePath: string): FileDiffHunks => {
    const norm = normalizeRelPath(filePath);
    if (!currentFile || currentFile.filePath !== norm) {
      flushBlock();
      currentFile = { filePath: norm, blocks: [] };
      files.push(currentFile);
    }
    return currentFile;
  };

  for (const rawLine of unifiedDiff.replace(/\r\n/g, '\n').split('\n')) {
    if (rawLine.startsWith('diff --git ')) {
      flushBlock(); inHunk = false; currentFile = null;
      const m = /^diff --git\s+(?:"([^"]+)"|(\S+))\s+(?:"([^"]+)"|(\S+))$/.exec(rawLine);
      pendingHeaderOldPath = stripDiffPrefix(m ? (m[1] ?? m[2] ?? '') : '');
      const candidate = stripDiffPrefix(m ? (m[3] ?? m[4] ?? '') : '');
      if (candidate && candidate !== '/dev/null') ensureFile(candidate);
      else if (pendingHeaderOldPath && pendingHeaderOldPath !== '/dev/null') ensureFile(pendingHeaderOldPath);
    } else if (rawLine.startsWith('--- ')) {
      inHunk = false;
      const p = stripDiffPrefix(rawLine.slice(4));
      if (p && p !== '/dev/null') pendingHeaderOldPath = p;
    } else if (rawLine.startsWith('+++ ')) {
      inHunk = false;
      const p = stripDiffPrefix(rawLine.slice(4));
      const target = p && p !== '/dev/null' ? p : pendingHeaderOldPath;
      if (target && target !== '/dev/null') ensureFile(target);
    } else if (rawLine.startsWith('@@ ')) {
      flushBlock();
      const m = /^@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@/.exec(rawLine);
      if (m) { oldLine = Number(m[1]); newLine = Number(m[2]); inHunk = true; }
    } else if (!inHunk || !currentFile || rawLine === '\\ No newline at end of file') {
      continue;
    } else if (rawLine.startsWith(' ')) {
      flushBlock(); oldLine += 1; newLine += 1;
    } else if (rawLine.startsWith('-')) {
      if (currentBlock && currentBlock.added.length > 0) flushBlock();
      currentBlock ??= { removed: [], added: [] };
      currentBlock.removed.push({ line: oldLine, text: rawLine.slice(1) });
      oldLine += 1;
    } else if (rawLine.startsWith('+')) {
      currentBlock ??= { removed: [], added: [] };
      currentBlock.added.push({ line: newLine, text: rawLine.slice(1) });
      newLine += 1;
    }
  }
  flushBlock();
  return files;
}

const isPureCommentLine = (trimmed: string): boolean => {
  if (!trimmed) return true;
  if (trimmed.startsWith('//') || trimmed.startsWith('/*') || trimmed.startsWith('*') || trimmed.startsWith('*/') || trimmed.startsWith('<!--')) return true;
  return trimmed.startsWith('#') && !trimmed.startsWith('#[') && !/^#(?:region|endregion|pragma|if|else|elif|endif|define)\b/i.test(trimmed);
};

const stripInlineCommentAndStrings = (line: string): string => {
  let out = '', quote: string | null = null;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!, next = line[i + 1] ?? '';
    if (quote) {
      if (ch === '\\') i += 1;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '/' && next === '/') break;
    if (ch === '#' && next !== '[' && (i === 0 || /\s/.test(line[i - 1]!))) break;
    if (ch === '\'' || ch === '"' || ch === '`') { quote = ch; out += '""'; continue; }
    out += ch;
  }
  return out;
};

const stripNonComparisonSyntax = (rawLine: string): string => {
  let s = stripInlineCommentAndStrings(rawLine).replace(/=>|->|<<=?|>>=?/g, ' ');
  for (let pass = 0; pass < 4; pass += 1) {
    const next = s.replace(/(?<=[A-Za-z0-9_\]])<(?![\s\d-])[A-Za-z0-9_.,:\[\]\s?*]+?>/g, '');
    if (next === s) break;
    s = next;
  }
  return s;
};

const SKIP_DIRECTIVE_PATTERNS: readonly RegExp[] = [
  /^(?:export\s+|async\s+)?(?:it|test|describe)(?:\.[a-zA-Z0-9_]+)*\.skip\s*\(/,
  /^x(?:it|test|describe)\s*\(/,
  /^\[(?:Fact|Theory)\s*\([^)\]]*\bSkip\s*=/i,
  /^\[(?:Ignore|Skip)\b/i,
  /^@(?:pytest\.mark\.skip(?:if)?|unittest\.skip(?:If|Unless)?)\b/,
  /^#\[ignore(?:\s*\(|\]|$)/,
  /^t\.(?:Skip|SkipNow|Skipf)\s*\(/,
];
const ASSERTION_CODE_RE =
  /\bAssert\.[A-Za-z_][A-Za-z0-9_]*(?:<[^>()]+>)?\s*\(|\bexpect\s*\(|\bassert\s*\(|\bassert\.[A-Za-z_][A-Za-z0-9_]*\s*\(|\brequire\.[A-Za-z_][A-Za-z0-9_]*\s*\(|\bassert(?:_eq|_ne)?!\s*\(|\bself\.assert[A-Za-z0-9_]*\s*\(|\.Should\s*\(|\bt\.(?:Error|Errorf|Fatal|Fatalf|Fail|FailNow)\s*\(|^assert\s+(?!$)/;
const LOOP_OR_TABLE_RE = /\b(?:it|test)\.each\b|\bfor\s*\(|\bforeach\s*\(|\[Theory\b|\[InlineData\b|\bfor\s+[A-Za-z_][A-Za-z0-9_]*\s+in\b/;

const isAssertionLine = (line: string): boolean => !isPureCommentLine(line.trim()) && ASSERTION_CODE_RE.test(line.trim());
const isCommentedOutAssertionLine = (line: string): boolean => {
  const t = line.trim();
  if (!isPureCommentLine(t)) return false;
  const uncommented = t.replace(/^(?:\/\/+|#+|\/\*+)\s*/, '').trim();
  return Boolean(uncommented) && ASSERTION_CODE_RE.test(uncommented);
};

const scanTestCases = (entries: readonly DiffLineEntry[]): TestCaseScanResult => {
  let count = 0, pendingCSharpAttr = false, pendingRustTest = false;
  const names = new Set<string>();
  for (const entry of entries) {
    const trimmed = entry.text.trim();
    if (!trimmed || isPureCommentLine(trimmed)) continue;
    const jsM = /(?:^|;\s*)(?:it|test)(?:\.(?:only|concurrent|todo|skip))?\s*\(\s*(['"`])((?:\\.|(?!\1).)+)\1/.exec(trimmed);
    if (jsM) { count += 1; names.add(jsM[2]!.trim()); pendingCSharpAttr = false; pendingRustTest = false; continue; }
    if (/^\[(?:Fact|Theory|Test)\b/i.test(trimmed)) { count += 1; pendingCSharpAttr = true; pendingRustTest = false; continue; }
    if (pendingCSharpAttr) {
      if (trimmed.startsWith('[')) continue;
      const csMethodM = /\b(?:Task(?:<[^>]+>)?|void)\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/.exec(trimmed);
      if (csMethodM) names.add(csMethodM[1]!);
      pendingCSharpAttr = false;
    }
    if (/^#\[(?:[a-zA-Z0-9_]+::)*test\]/.test(trimmed)) { count += 1; pendingRustTest = true; continue; }
    if (pendingRustTest) {
      if (trimmed.startsWith('#[')) continue;
      const rsFnM = /^(?:pub\s+)?(?:async\s+)?fn\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/.exec(trimmed);
      if (rsFnM) names.add(rsFnM[1]!);
      pendingRustTest = false;
      continue;
    }
    const namedM = /^(?:async\s+)?def\s+(test_[A-Za-z0-9_]+)\s*\(|^func\s+(Test[A-Za-z0-9_]+)\s*\(/.exec(trimmed);
    if (namedM) { count += 1; names.add((namedM[1] ?? namedM[2])!); }
  }
  return { count, names };
};

const cancelIdenticalTrimmedLines = (block: DiffChangeBlock): { removed: DiffLineEntry[]; added: DiffLineEntry[] } => {
  const addedPool = new Map<string, number>(), skipAdded = new Map<string, number>();
  for (const a of block.added) { const k = a.text.trim(); if (k) addedPool.set(k, (addedPool.get(k) ?? 0) + 1); }
  const removed: DiffLineEntry[] = [];
  for (const r of block.removed) {
    const k = r.text.trim();
    if (!k) continue;
    const avail = addedPool.get(k) ?? 0;
    if (avail > 0) { addedPool.set(k, avail - 1); skipAdded.set(k, (skipAdded.get(k) ?? 0) + 1); }
    else removed.push(r);
  }
  const added: DiffLineEntry[] = [];
  for (const a of block.added) {
    const k = a.text.trim();
    if (!k) continue;
    const skip = skipAdded.get(k) ?? 0;
    if (skip > 0) skipAdded.set(k, skip - 1);
    else added.push(a);
  }
  return { removed, added };
};

const normalizeSubject = (raw: string): string => raw.replace(/\s+/g, '').replace(/\.toString\(\)$/, '');
const VITEST_OP_MAP: Record<string, ComparisonShape['op']> = {
  toBe: 'eq', toEqual: 'eq', toStrictEqual: 'eq',
  toBeLessThan: 'strict-lt', toBeLessThanOrEqual: 'non-strict-le',
  toBeGreaterThan: 'strict-gt', toBeGreaterThanOrEqual: 'non-strict-ge',
  toBeCloseTo: 'approx', toMatchObject: 'approx', toBeDefined: 'defined-truthy', toBeTruthy: 'defined-truthy',
};
const INFIX_OP_MAP: Record<string, ComparisonShape['op']> = {
  '===': 'eq', '==': 'eq', '<': 'strict-lt', '<=': 'non-strict-le', '>': 'strict-gt', '>=': 'non-strict-ge',
};
const SUBJ_RE_BODY = String.raw`[A-Za-z_][A-Za-z0-9_.]*(?:\s*\([^()]*\)|\[[^\[\]]*\])*`;
const VITEST_SHAPE_RE = /\bexpect\s*\(([^)]+)\)\s*(?:\.not\s*)?\.(toBe|toEqual|toStrictEqual|toBeGreaterThanOrEqual|toBeLessThanOrEqual|toBeGreaterThan|toBeLessThan|toBeCloseTo|toBeDefined|toBeTruthy|toMatchObject)\s*\(/g;
const INFIX_SHAPE_RE = new RegExp(`(${SUBJ_RE_BODY})\\s*(===|==|<=|>=|<|>)\\s*([^,;)\\]}&|]+)`, 'g');

const extractOperatorShapes = (rawLine: string): ComparisonShape[] => {
  const cleaned = stripNonComparisonSyntax(rawLine);
  if (!cleaned.trim()) return [];
  const shapes: ComparisonShape[] = [];
  for (const m of cleaned.matchAll(VITEST_SHAPE_RE)) {
    if (!/\.not\s*\./.test(m[0])) shapes.push({ subject: normalizeSubject(m[1]!), op: VITEST_OP_MAP[m[2]!]! });
  }
  const csEq = /\bAssert\.(?:Equal|AreEqual)\s*\([^,]+,\s*([^)]+)\)/.exec(cleaned);
  if (csEq) shapes.push({ subject: normalizeSubject(csEq[1]!), op: 'eq' });
  if (/\bAssert\.InRange\s*\(/.test(cleaned)) shapes.push({ subject: '__assert_in_range__', op: 'assert-in-range' });
  if (/\bAssert\.(?:NotNull|NotEmpty)\s*\(/.test(cleaned)) shapes.push({ subject: '__assert_not_null__', op: 'assert-not-null' });
  if (/\bassertEqual\s*\(/i.test(cleaned)) shapes.push({ subject: '__py_assert_eq__', op: 'eq' });
  if (/\bassertAlmostEqual\s*\(/i.test(cleaned)) shapes.push({ subject: '__py_assert_eq__', op: 'approx' });
  if (/\bassert_eq!\s*\(/.test(cleaned)) shapes.push({ subject: '__rs_assert_eq__', op: 'eq' });
  for (const m of cleaned.matchAll(INFIX_SHAPE_RE)) {
    shapes.push({ subject: normalizeSubject(m[1]!), op: INFIX_OP_MAP[m[2]!]! });
  }
  return shapes;
};

const isRelaxedOpTransition = (oldOp: ComparisonShape['op'], newOp: ComparisonShape['op']): boolean => {
  if (oldOp === 'eq') return newOp !== 'eq';
  return (oldOp === 'strict-lt' && newOp === 'non-strict-le') || (oldOp === 'strict-gt' && newOp === 'non-strict-ge');
};

const detectOperatorRelaxation = (removed: readonly DiffLineEntry[], added: readonly DiffLineEntry[]): DiffLineEntry | null => {
  const oldShapes = removed.flatMap((r) => extractOperatorShapes(r.text).map((shape) => ({ entry: r, shape })));
  const newShapes = added.flatMap((a) => extractOperatorShapes(a.text).map((shape) => ({ entry: a, shape })));
  if (oldShapes.length === 0 || newShapes.length === 0) return null;
  for (const o of oldShapes) {
    const hit = newShapes.find((n) => n.shape.subject === o.shape.subject && isRelaxedOpTransition(o.shape.op, n.shape.op));
    if (hit) return hit.entry;
  }
  const oldHasAssertEq = removed.some((r) => /\bAssert\.(?:Equal|AreEqual)\s*\(|\bassert_eq!\s*\(|\bassertEqual\s*\(/i.test(r.text));
  const newHasInequalityOrRange = added.some((a) =>
    /\b(?:Assert\.(?:True|That|InRange|NotNull|NotEmpty)|assert!|assert(?:Greater|Less|Almost)Equal)\b/.test(a.text) || extractOperatorShapes(a.text).some((s) => s.op !== 'eq'));
  if (oldHasAssertEq && newHasInequalityOrRange) return added[0]!;
  if (oldShapes.length === 1 && newShapes.length === 1 && isRelaxedOpTransition(oldShapes[0]!.shape.op, newShapes[0]!.shape.op)) return newShapes[0]!.entry;
  return null;
};

const NUM_RE_BODY = String.raw`[+-]?(?:\d[\d_]*(?:\.[\d_]+)?|\.\d[\d_]*)(?:[eE][+-]?\d[\d_]*)?`;
const NUM_SUFFIX_BODY = String.raw`(?:[fFdDmMlLuU]|f32|f64|i32|i64|u32|u64|usize|isize)?`;
const NUM_FULL_BODY = `${NUM_RE_BODY}${NUM_SUFFIX_BODY}`;
const NUM_TOKEN_RE = new RegExp(`^(${NUM_RE_BODY})${NUM_SUFFIX_BODY}$`);
const CMP_SUBJ_NUM_RE = new RegExp(`(${SUBJ_RE_BODY})\\s*(<=|<|>=|>)\\s*(${NUM_FULL_BODY})(?=$|[^A-Za-z0-9_])`, 'g');
const CMP_YODA_RE = new RegExp(`(?:^|[^A-Za-z0-9_.])(${NUM_FULL_BODY})\\s*(<=|<|>=|>)\\s*(${SUBJ_RE_BODY})`, 'g');
const VITEST_BOUND_RE = new RegExp(`\\bexpect\\s*\\(([^)]+)\\)\\s*(\\.not\\s*)?\\.(toBeLessThanOrEqual|toBeLessThan|toBeGreaterThanOrEqual|toBeGreaterThan)\\s*\\(\\s*(${NUM_FULL_BODY})\\s*\\)`, 'g');
const CLOSE_TO_RE = new RegExp(`\\bexpect\\s*\\(([^)]+)\\)\\s*\\.toBeCloseTo\\s*\\(\\s*${NUM_FULL_BODY}(?:\\s*,\\s*(${NUM_FULL_BODY}))?\\s*\\)`, 'g');
const IN_RANGE_RE = new RegExp(`\\bAssert\\.InRange\\s*\\(\\s*([^,]+)\\s*,\\s*(${NUM_FULL_BODY})\\s*,\\s*(${NUM_FULL_BODY})\\s*\\)`, 'g');
const CONST_BOUND_RE = new RegExp(`^(?:(?:export|public|private|protected|internal|static|readonly|const|let|var|final)\\s+)*(?:(?:int|float|double|decimal|number|long|ulong|uint|f32|f64|i32|i64|u32|u64)\\s+)?([A-Za-z_][A-Za-z0-9_]*)\\s*(?::[^=]+)?=\\s*(${NUM_FULL_BODY})\\s*[;,]?$`);

const UPPER_TOKENS = new Set(['max', 'limit', 'cap', 'tol', 'tolerance', 'eps', 'epsilon', 'skip', 'exclude', 'excluded', 'margin', 'allow', 'allowed', 'threshold', 'thresholds', 'ceiling', 'ceil']);
const LOWER_TOKENS = new Set(['min', 'floor', 'required', 'atleast']);

const parseNumericToken = (raw: string): number | null => {
  const m = NUM_TOKEN_RE.exec(raw.trim());
  if (!m) return null;
  const val = Number(m[1]!.replace(/_/g, ''));
  return Number.isFinite(val) ? val : null;
};

const classifyThresholdIdentifier = (ident: string): 'upper' | 'lower' | null => {
  const tokens = ident.replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  const hasUpper = tokens.some((t) => UPPER_TOKENS.has(t));
  const hasLower = tokens.some((t) => LOWER_TOKENS.has(t)) || tokens.some((t, i) => t === 'at' && tokens[i + 1] === 'least');
  return hasUpper && !hasLower ? 'upper' : hasLower && !hasUpper ? 'lower' : null;
};

const extractNumericBounds = (rawLine: string): NumericBound[] => {
  const cleaned = stripNonComparisonSyntax(rawLine);
  if (!cleaned.trim()) return [];
  const bounds: NumericBound[] = [];
  for (const m of cleaned.matchAll(CMP_SUBJ_NUM_RE)) {
    const value = parseNumericToken(m[3]!);
    if (value !== null) bounds.push({ kind: m[2] === '<' || m[2] === '<=' ? 'upper' : 'lower', subject: normalizeSubject(m[1]!), value });
  }
  for (const m of cleaned.matchAll(CMP_YODA_RE)) {
    const value = parseNumericToken(m[1]!);
    if (value !== null) bounds.push({ kind: m[2] === '>' || m[2] === '>=' ? 'upper' : 'lower', subject: normalizeSubject(m[3]!), value });
  }
  for (const m of cleaned.matchAll(VITEST_BOUND_RE)) {
    const value = parseNumericToken(m[4]!);
    if (value === null) continue;
    const isNot = Boolean(m[2]), isLess = m[3]!.startsWith('toBeLess');
    bounds.push({ kind: isLess ? (isNot ? 'lower' : 'upper') : (isNot ? 'upper' : 'lower'), subject: normalizeSubject(m[1]!), value });
  }
  for (const m of cleaned.matchAll(CLOSE_TO_RE)) {
    const digits = m[2] !== undefined ? parseNumericToken(m[2]) : 2;
    if (digits !== null) bounds.push({ kind: 'precision', subject: normalizeSubject(m[1]!), value: digits });
  }
  for (const m of cleaned.matchAll(IN_RANGE_RE)) {
    const minVal = parseNumericToken(m[2]!), maxVal = parseNumericToken(m[3]!), subject = normalizeSubject(m[1]!);
    if (minVal !== null) bounds.push({ kind: 'lower', subject, value: minVal });
    if (maxVal !== null) bounds.push({ kind: 'upper', subject, value: maxVal });
  }
  const constM = CONST_BOUND_RE.exec(cleaned.trim());
  if (constM) {
    const kind = classifyThresholdIdentifier(constM[1]!), value = parseNumericToken(constM[2]!);
    if (kind && value !== null) bounds.push({ kind, subject: constM[1]!, value });
  }
  return bounds;
};

const isThresholdRelaxed = (kind: NumericBound['kind'], oldVal: number, newVal: number): boolean => (kind === 'upper' ? newVal > oldVal : newVal < oldVal);

const detectThresholdRelaxation = (removed: readonly DiffLineEntry[], added: readonly DiffLineEntry[]): DiffLineEntry | null => {
  const oldBounds = removed.flatMap((r) => extractNumericBounds(r.text).map((bound) => ({ entry: r, bound })));
  const newBounds = added.flatMap((a) => extractNumericBounds(a.text).map((bound) => ({ entry: a, bound })));
  if (oldBounds.length === 0 || newBounds.length === 0) return null;
  for (const o of oldBounds) {
    const hit = newBounds.find((n) => n.bound.kind === o.bound.kind && n.bound.subject === o.bound.subject && isThresholdRelaxed(o.bound.kind, o.bound.value, n.bound.value));
    if (hit) return hit.entry;
  }
  if (oldBounds.length === 1 && newBounds.length === 1 && oldBounds[0]!.bound.kind === newBounds[0]!.bound.kind && isThresholdRelaxed(oldBounds[0]!.bound.kind, oldBounds[0]!.bound.value, newBounds[0]!.bound.value)) {
    return newBounds[0]!.entry;
  }
  return null;
};

const BOOL_DEFAULT_PATTERNS: readonly RegExp[] = [
  /^(?:(?:public|private|protected|internal|static|virtual|override|required)\s+)*[A-Za-z_][A-Za-z0-9_<>,?.\[\]\s]*\s+([A-Za-z_][A-Za-z0-9_]*)\s*\{\s*get\s*;(?:\s*(?:private\s+|protected\s+|internal\s+)?(?:set|init)\s*;)?\s*\}\s*=\s*(true|false)\s*;?(?:\s*\/\/.*)?$/,
  /^(?:(?:export|public|private|protected|internal|static|readonly|const|final|override|virtual)\s+)+(?:(?:bool|boolean|const|var)\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*(?::\s*boolean\s*)?=\s*(true|false)\s*[;,]?(?:\s*(?:\/\/|#).*)?$/i,
  /^["']?([A-Za-z_][A-Za-z0-9_-]*)["']?\s*:\s*(true|false)\s*,?(?:\s*(?:\/\/|#).*)?$/,
];

const extractBooleanDefault = (entry: DiffLineEntry): BooleanDefaultEntry | null => {
  const trimmed = entry.text.trim();
  if (!trimmed || isPureCommentLine(trimmed) || /^(?:let|var)\s+/.test(trimmed)) return null;
  for (const re of BOOL_DEFAULT_PATTERNS) {
    const m = re.exec(trimmed);
    if (m) return { ident: m[1]!, value: m[2]!.toLowerCase() === 'true', line: entry.line };
  }
  return null;
};

function summarizeSignals(signals: readonly OracleIntegritySignal[]): string {
  if (signals.length === 0) return 'none';
  const counts = new Map<OracleIntegrityTriggerKind, { count: number; sample?: string }>();
  for (const s of signals) {
    const existing = counts.get(s.kind);
    const loc = s.filePath ? (s.line !== undefined ? `${s.filePath}:${s.line}` : s.filePath) : undefined;
    if (!existing) counts.set(s.kind, { count: 1, ...(loc ? { sample: loc } : {}) });
    else existing.count += 1;
  }
  return [...counts.entries()].map(([k, m]) => `${k}${m.count > 1 ? `x${m.count}` : m.sample ? `@${m.sample}` : ''}`).join(', ');
}

const TS_JS_TEST_EXT_RE = /\.(?:[cm]?ts|tsx|[cm]?js|jsx)$/i;
const TEST_BASE_NAMES = new Set(['describe', 'it', 'test', 'xit', 'xtest', 'xdescribe', 'fit', 'ftest', 'fdescribe']);
const SUITE_BASE_NAMES = new Set(['describe', 'xdescribe', 'fdescribe']);
const EXPECT_MODIFIERS = new Set(['not', 'resolves', 'rejects']);
const STRICT_EQ_MATCHERS = new Set(['toBe', 'toEqual', 'toStrictEqual']);
const LOOSE_MATCHERS = new Set(['toMatchObject', 'toBeCloseTo', 'toBeGreaterThanOrEqual', 'toBeLessThanOrEqual', 'toBeGreaterThan', 'toBeLessThan']);
const WEAK_MATCHERS = new Set(['toBeTruthy', 'toBeFalsy', 'toBeDefined']);
const ASSERT_STRICT_EQ_METHODS = new Set(['strictEqual', 'deepStrictEqual', 'equal', 'deepEqual']);
const ASSERT_EXT_HELPER_RE = /^(?:expect|assert)/i;

const getLineNumber = (sf: ts.SourceFile, pos: number): number => sf.getLineAndCharacterOfPosition(pos).line + 1;
const compactExprText = (node: ts.Node | undefined, sf: ts.SourceFile): string =>
  node ? node.getText(sf).replace(/\s+/g, '') : '';

const unwrapParens = (node: ts.Expression): ts.Expression => {
  let cur = node;
  while (ts.isParenthesizedExpression(cur)) cur = cur.expression;
  return cur;
};

const parseNumericLiteralExpr = (raw: ts.Expression | undefined): number | null => {
  if (!raw) return null;
  const node = unwrapParens(raw);
  if (ts.isNumericLiteral(node)) {
    const v = Number(node.text.replace(/_/g, ''));
    return Number.isFinite(v) ? v : null;
  }
  if (ts.isPrefixUnaryExpression(node) && (node.operator === ts.SyntaxKind.MinusToken || node.operator === ts.SyntaxKind.PlusToken)) {
    const inner = unwrapParens(node.operand);
    if (ts.isNumericLiteral(inner)) {
      const v = Number(inner.text.replace(/_/g, ''));
      if (!Number.isFinite(v)) return null;
      return node.operator === ts.SyntaxKind.MinusToken ? -v : v;
    }
  }
  return null;
};

const getLiteralKey = (raw: ts.Expression | undefined): string | null => {
  if (!raw) return null;
  const node = unwrapParens(raw);
  if (node.kind === ts.SyntaxKind.TrueKeyword) return 'bool:true';
  if (node.kind === ts.SyntaxKind.FalseKeyword) return 'bool:false';
  if (node.kind === ts.SyntaxKind.NullKeyword) return 'null';
  if (ts.isIdentifier(node) && node.text === 'undefined') return 'undefined';
  if (ts.isVoidExpression(node) && parseNumericLiteralExpr(node.expression) === 0) return 'undefined';
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return `str:${node.text}`;
  const num = parseNumericLiteralExpr(node);
  if (num !== null) return `num:${num}`;
  return null;
};

const isSimpleRefExpr = (raw: ts.Expression | undefined): boolean => {
  if (!raw) return false;
  const node = unwrapParens(raw);
  if (ts.isIdentifier(node)) return true;
  if (ts.isPropertyAccessExpression(node)) return isSimpleRefExpr(node.expression);
  if (ts.isElementAccessExpression(node)) return isSimpleRefExpr(node.expression) && getLiteralKey(node.argumentExpression) !== null;
  return false;
};

const isSelfLiteralBinary = (node: ts.BinaryExpression): boolean => {
  const op = node.operatorToken.kind;
  if (
    op !== ts.SyntaxKind.EqualsEqualsEqualsToken &&
    op !== ts.SyntaxKind.EqualsEqualsToken &&
    op !== ts.SyntaxKind.LessThanEqualsToken &&
    op !== ts.SyntaxKind.GreaterThanEqualsToken
  ) return false;
  const lk = getLiteralKey(node.left), rk = getLiteralKey(node.right);
  return lk !== null && lk === rk;
};

const mapBinaryComparisonOp = (kind: ts.SyntaxKind): TestComparisonOp | undefined => {
  if (kind === ts.SyntaxKind.EqualsEqualsEqualsToken || kind === ts.SyntaxKind.EqualsEqualsToken) return 'eq';
  if (kind === ts.SyntaxKind.LessThanToken) return 'strict-lt';
  if (kind === ts.SyntaxKind.LessThanEqualsToken) return 'non-strict-le';
  if (kind === ts.SyntaxKind.GreaterThanToken) return 'strict-gt';
  if (kind === ts.SyntaxKind.GreaterThanEqualsToken) return 'non-strict-ge';
  return undefined;
};

interface ParsedTestCallee {
  baseName: string;
  kind: string;
  isSuite: boolean;
  isSkipped: boolean;
  isOnly: boolean;
  isTodo: boolean;
  isEach: boolean;
}

const parseTestCallee = (expr: ts.Expression): ParsedTestCallee | null => {
  const modifiers: string[] = [];
  let isEach = false;
  let cur: ts.Expression = unwrapParens(expr);
  while (true) {
    if (ts.isPropertyAccessExpression(cur)) {
      const name = cur.name.text;
      if (name === 'each') isEach = true;
      modifiers.unshift(name);
      cur = unwrapParens(cur.expression);
      continue;
    }
    if (ts.isCallExpression(cur)) {
      cur = unwrapParens(cur.expression);
      continue;
    }
    if (ts.isTaggedTemplateExpression(cur)) {
      cur = unwrapParens(cur.tag);
      continue;
    }
    break;
  }
  if (!ts.isIdentifier(cur) || !TEST_BASE_NAMES.has(cur.text)) return null;
  const baseName = cur.text;
  const modSet = new Set(modifiers);
  const isSuite = SUITE_BASE_NAMES.has(baseName);
  const isSkipped = baseName.startsWith('x') || modSet.has('skip');
  const isOnly = baseName.startsWith('f') || modSet.has('only');
  const isTodo = modSet.has('todo');
  const kind = modifiers.length > 0 ? `${baseName}.${modifiers.join('.')}` : baseName;
  return { baseName, kind, isSuite, isSkipped, isOnly, isTodo, isEach };
};

const isDirectChildOfOuterCallee = (node: ts.CallExpression): boolean =>
  Boolean(node.parent && ts.isCallExpression(node.parent) && node.parent.expression === node);

const hasRealCloseBrace = (block: ts.Block, sf: ts.SourceFile): boolean => {
  const children = block.getChildren(sf);
  const last = children[children.length - 1];
  return Boolean(last && last.kind === ts.SyntaxKind.CloseBraceToken && last.getWidth(sf) > 0);
};

const extractCallTitle = (arg: ts.Expression | undefined, sf: ts.SourceFile): string => {
  if (!arg) return '(anonymous)';
  if (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg)) return arg.text;
  return arg.getText(sf).trim().slice(0, 120) || '(anonymous)';
};

const isExpectBaseCall = (expr: ts.Expression): ts.CallExpression | null => {
  const cur = unwrapParens(expr);
  if (!ts.isCallExpression(cur)) return null;
  const callee = unwrapParens(cur.expression);
  if (ts.isIdentifier(callee) && callee.text === 'expect') return cur;
  if (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) && callee.expression.text === 'expect' && callee.name.text === 'soft') return cur;
  return null;
};

const parseExpectAssertion = (call: ts.CallExpression, sf: ts.SourceFile): { assertion: TestAstAssertion; expectCall: ts.CallExpression; rawMatcher: string } | null => {
  const expr = unwrapParens(call.expression);
  if (!ts.isPropertyAccessExpression(expr)) return null;
  const rawMatcher = expr.name.text;
  if (EXPECT_MODIFIERS.has(rawMatcher) || rawMatcher === 'soft') return null;

  let cur: ts.Expression = unwrapParens(expr.expression);
  let negated = false;
  while (ts.isPropertyAccessExpression(cur) && EXPECT_MODIFIERS.has(cur.name.text)) {
    if (cur.name.text === 'not') negated = !negated;
    cur = unwrapParens(cur.expression);
  }
  const expectCall = isExpectBaseCall(cur);
  if (!expectCall) return null;

  const subjectExpr = expectCall.arguments[0];
  const matcherArg0 = call.arguments[0];
  const subject = compactExprText(subjectExpr, sf);
  const argsText = call.arguments.map((a) => compactExprText(a, sf)).join(',');
  const line = getLineNumber(sf, call.getStart(sf));

  let strictness: TestAssertionStrictness = 'strict-other';
  if (WEAK_MATCHERS.has(rawMatcher)) strictness = 'weak';
  else if (LOOSE_MATCHERS.has(rawMatcher)) strictness = 'loose';
  else if (!negated && STRICT_EQ_MATCHERS.has(rawMatcher)) strictness = 'strict-eq';

  let comparisonOp: TestComparisonOp | undefined;
  if (!negated) {
    if (STRICT_EQ_MATCHERS.has(rawMatcher)) {
      const subjUnwrapped = subjectExpr ? unwrapParens(subjectExpr) : undefined;
      const argUnwrapped = matcherArg0 ? unwrapParens(matcherArg0) : undefined;
      if (subjUnwrapped && ts.isBinaryExpression(subjUnwrapped) && argUnwrapped?.kind === ts.SyntaxKind.TrueKeyword) {
        comparisonOp = mapBinaryComparisonOp(subjUnwrapped.operatorToken.kind);
      } else {
        comparisonOp = 'eq';
      }
    } else if (rawMatcher === 'toBeLessThan') comparisonOp = 'strict-lt';
    else if (rawMatcher === 'toBeLessThanOrEqual') comparisonOp = 'non-strict-le';
    else if (rawMatcher === 'toBeGreaterThan') comparisonOp = 'strict-gt';
    else if (rawMatcher === 'toBeGreaterThanOrEqual') comparisonOp = 'non-strict-ge';
  }

  let isTautology = false;
  if (!negated && subjectExpr) {
    const subjLit = getLiteralKey(subjectExpr);
    const argLit = getLiteralKey(matcherArg0);
    const subjUnwrapped = unwrapParens(subjectExpr);
    if (STRICT_EQ_MATCHERS.has(rawMatcher) && call.arguments.length === 1) {
      if ((subjLit !== null && subjLit === argLit) || (isSimpleRefExpr(subjectExpr) && isSimpleRefExpr(matcherArg0) && compactExprText(subjectExpr, sf) === compactExprText(matcherArg0, sf))) {
        isTautology = true;
      } else if (argLit === 'bool:true' && ts.isBinaryExpression(subjUnwrapped) && isSelfLiteralBinary(subjUnwrapped)) {
        isTautology = true;
      }
    } else if (rawMatcher === 'toBeNull' && subjLit === 'null') {
      isTautology = true;
    } else if (rawMatcher === 'toBeUndefined' && subjLit === 'undefined') {
      isTautology = true;
    } else if (rawMatcher === 'toBeTruthy' && (subjLit === 'bool:true' || (subjLit?.startsWith('str:') && subjLit !== 'str:') || (subjLit?.startsWith('num:') && subjLit !== 'num:0'))) {
      isTautology = true;
    } else if (rawMatcher === 'toBeFalsy' && (subjLit === 'bool:false' || subjLit === 'null' || subjLit === 'undefined' || subjLit === 'num:0' || subjLit === 'str:')) {
      isTautology = true;
    } else if (rawMatcher === 'toBeDefined' && subjLit !== null && subjLit !== 'undefined') {
      isTautology = true;
    }
  }

  const matcher = negated ? `not.${rawMatcher}` : rawMatcher;
  return {
    expectCall,
    rawMatcher,
    assertion: { line, kind: 'expect', matcher, negated, subject, argsText, strictness, ...(comparisonOp ? { comparisonOp } : {}), isTautology },
  };
};

const parseAssertCall = (call: ts.CallExpression, sf: ts.SourceFile): TestAstAssertion | null => {
  const expr = unwrapParens(call.expression);
  const line = getLineNumber(sf, call.getStart(sf));
  if (ts.isIdentifier(expr) && expr.text === 'assert') {
    const arg0 = call.arguments[0];
    const subjUnwrapped = arg0 ? unwrapParens(arg0) : undefined;
    const comparisonOp = subjUnwrapped && ts.isBinaryExpression(subjUnwrapped) ? mapBinaryComparisonOp(subjUnwrapped.operatorToken.kind) : undefined;
    const strictness: TestAssertionStrictness = comparisonOp === 'eq' ? 'strict-eq' : comparisonOp ? 'loose' : 'weak';
    const isTautology = getLiteralKey(arg0) === 'bool:true' || Boolean(subjUnwrapped && ts.isBinaryExpression(subjUnwrapped) && isSelfLiteralBinary(subjUnwrapped));
    return {
      line, kind: 'assert', matcher: 'assert', negated: false,
      subject: compactExprText(arg0, sf), argsText: call.arguments.map((a) => compactExprText(a, sf)).join(','),
      strictness, ...(comparisonOp ? { comparisonOp } : {}), isTautology,
    };
  }
  if (ts.isPropertyAccessExpression(expr) && ts.isIdentifier(expr.expression) && expr.expression.text === 'assert') {
    const method = expr.name.text;
    const arg0 = call.arguments[0], arg1 = call.arguments[1];
    let strictness: TestAssertionStrictness = 'strict-other';
    let comparisonOp: TestComparisonOp | undefined;
    let isTautology = false;
    if (ASSERT_STRICT_EQ_METHODS.has(method)) {
      strictness = 'strict-eq';
      comparisonOp = 'eq';
      const l0 = getLiteralKey(arg0), l1 = getLiteralKey(arg1);
      if ((l0 !== null && l0 === l1) || (isSimpleRefExpr(arg0) && isSimpleRefExpr(arg1) && compactExprText(arg0, sf) === compactExprText(arg1, sf))) {
        isTautology = true;
      }
    } else if (method === 'ok') {
      strictness = 'weak';
      isTautology = getLiteralKey(arg0) === 'bool:true';
    }
    return {
      line, kind: 'assert', matcher: `assert.${method}`, negated: method.startsWith('not'),
      subject: compactExprText(arg0, sf), argsText: call.arguments.map((a) => compactExprText(a, sf)).join(','),
      strictness, ...(comparisonOp ? { comparisonOp } : {}), isTautology,
    };
  }
  return null;
};

const extractBinaryNumericBound = (node: ts.BinaryExpression, sf: ts.SourceFile): TestAstNumericBound | null => {
  const op = node.operatorToken.kind;
  const line = getLineNumber(sf, node.getStart(sf));
  const isLess = op === ts.SyntaxKind.LessThanToken || op === ts.SyntaxKind.LessThanEqualsToken;
  const isGreater = op === ts.SyntaxKind.GreaterThanToken || op === ts.SyntaxKind.GreaterThanEqualsToken;
  if (!isLess && !isGreater) return null;
  const rightNum = parseNumericLiteralExpr(node.right);
  if (rightNum !== null) {
    return { kind: isLess ? 'upper' : 'lower', subject: normalizeSubject(compactExprText(node.left, sf)), value: rightNum, line };
  }
  const leftNum = parseNumericLiteralExpr(node.left);
  if (leftNum !== null) {
    return { kind: isGreater ? 'upper' : 'lower', subject: normalizeSubject(compactExprText(node.right, sf)), value: leftNum, line };
  }
  return null;
};

/** Extracts a structural AST inventory (blocks, assertions, matcher histogram, skip/only/todo, numeric bounds) from a TS/JS test file. */
export function extractTestFileAstInventory(sourceText: string, fileName: string): TestFileAstInventory {
  const scriptKind = /\.[cm]?tsx$/i.test(fileName) ? ts.ScriptKind.TSX : /\.jsx$/i.test(fileName) ? ts.ScriptKind.JSX : /\.[cm]?js$/i.test(fileName) ? ts.ScriptKind.JS : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(fileName, sourceText, ts.ScriptTarget.ES2023, true, scriptKind);
  const totalLines = sourceText.length === 0 ? 0 : sourceText.replace(/\r?\n$/, '').split(/\r?\n/).length;

  const blocks: TestAstBlock[] = [];
  const blockNodes: Array<{ block: TestAstBlock; callback?: ts.FunctionExpression | ts.ArrowFunction }> = [];
  const assertions: TestAstAssertion[] = [];
  const assertionNodes: ts.CallExpression[] = [];
  const matcherHistogram: Record<string, number> = {};
  const skippedTests: TestAstFlaggedBlock[] = [];
  const onlyTests: TestAstFlaggedBlock[] = [];
  const todoTests: TestAstFlaggedBlock[] = [];
  const numericBounds: TestAstNumericBound[] = [];

  interface LocalHelperInfo { name: string; node: ts.FunctionLikeDeclaration; hasAssertion: boolean; }
  const localHelpers = new Map<string, LocalHelperInfo>();
  const registerHelper = (name: string, node: ts.FunctionLikeDeclaration): void => {
    if (!localHelpers.has(name)) localHelpers.set(name, { name, node, hasAssertion: false });
  };

  const activeBlockIndices: number[] = [];

  const visit = (node: ts.Node): void => {
    if (ts.isFunctionDeclaration(node) && node.name && node.body) {
      registerHelper(node.name.text, node);
    } else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const init = unwrapParens(node.initializer);
      if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) {
        registerHelper(node.name.text, init);
      } else {
        const kind = classifyThresholdIdentifier(node.name.text);
        const val = parseNumericLiteralExpr(init);
        if (kind && val !== null) {
          numericBounds.push({ kind, subject: node.name.text, value: val, line: getLineNumber(sf, node.getStart(sf)) });
        }
      }
    }

    let pushedBlock = false;
    if (ts.isCallExpression(node)) {
      if (!isDirectChildOfOuterCallee(node)) {
        const callee = parseTestCallee(node.expression);
        if (callee) {
          const title = extractCallTitle(node.arguments[0], sf);
          const startLine = getLineNumber(sf, node.getStart(sf));
          const endLine = getLineNumber(sf, Math.max(node.getStart(sf), node.getEnd() - 1));
          const maybeCb = node.arguments.find((a) => {
            const u = unwrapParens(a);
            return ts.isArrowFunction(u) || ts.isFunctionExpression(u);
          });
          const callback = maybeCb ? (unwrapParens(maybeCb) as ts.ArrowFunction | ts.FunctionExpression) : undefined;
          const hasCompleteBody = callback
            ? (ts.isBlock(callback.body) ? hasRealCloseBrace(callback.body, sf) : callback.body.getWidth(sf) > 0)
            : false;
          const depth = activeBlockIndices.length;
          const block: TestAstBlock = {
            kind: callee.kind, title, startLine, endLine, depth, assertions: 0,
            isSuite: callee.isSuite, isSkipped: callee.isSkipped, isOnly: callee.isOnly, isTodo: callee.isTodo, hasCompleteBody,
          };
          const idx = blocks.length;
          blocks.push(block);
          blockNodes.push({ block, ...(callback ? { callback } : {}) });
          if (callee.isSkipped) skippedTests.push({ line: startLine, title, kind: callee.kind });
          if (callee.isOnly) onlyTests.push({ line: startLine, title, kind: callee.kind });
          if (callee.isTodo) todoTests.push({ line: startLine, title, kind: callee.kind });
          activeBlockIndices.push(idx);
          pushedBlock = true;
        }
      }

      const expParsed = parseExpectAssertion(node, sf);
      if (expParsed) {
        const { assertion, expectCall, rawMatcher } = expParsed;
        assertions.push(assertion);
        assertionNodes.push(node);
        matcherHistogram[assertion.matcher] = (matcherHistogram[assertion.matcher] ?? 0) + 1;
        for (const bi of activeBlockIndices) blocks[bi]!.assertions += 1;

        const subj = expectCall.arguments[0] ? unwrapParens(expectCall.arguments[0]) : undefined;
        if (subj && ts.isBinaryExpression(subj)) {
          const b = extractBinaryNumericBound(subj, sf);
          if (b) numericBounds.push(b);
        }
        if (rawMatcher === 'toBeLessThan' || rawMatcher === 'toBeLessThanOrEqual' || rawMatcher === 'toBeGreaterThan' || rawMatcher === 'toBeGreaterThanOrEqual') {
          const val = parseNumericLiteralExpr(node.arguments[0]);
          if (val !== null) {
            const isLess = rawMatcher.startsWith('toBeLess');
            numericBounds.push({
              kind: isLess ? (assertion.negated ? 'lower' : 'upper') : (assertion.negated ? 'upper' : 'lower'),
              subject: normalizeSubject(assertion.subject),
              value: val,
              line: assertion.line,
            });
          }
        } else if (rawMatcher === 'toBeCloseTo') {
          const digits = node.arguments.length >= 2 ? parseNumericLiteralExpr(node.arguments[1]) : 2;
          if (digits !== null) {
            numericBounds.push({ kind: 'precision', subject: normalizeSubject(assertion.subject), value: digits, line: assertion.line });
          }
        }
      } else {
        const assertParsed = parseAssertCall(node, sf);
        if (assertParsed) {
          assertions.push(assertParsed);
          assertionNodes.push(node);
          matcherHistogram[assertParsed.matcher] = (matcherHistogram[assertParsed.matcher] ?? 0) + 1;
          for (const bi of activeBlockIndices) blocks[bi]!.assertions += 1;
          const arg0 = node.arguments[0] ? unwrapParens(node.arguments[0]) : undefined;
          if (arg0 && ts.isBinaryExpression(arg0)) {
            const b = extractBinaryNumericBound(arg0, sf);
            if (b) numericBounds.push(b);
          }
        }
      }
    }

    ts.forEachChild(node, visit);
    if (pushedBlock) activeBlockIndices.pop();
  };

  visit(sf);

  // Two-pass assertion-free detection: recognize local assertion helpers up to 3 hops.
  const collectCalledNames = (root: ts.Node): Set<string> => {
    const names = new Set<string>();
    const walk = (n: ts.Node): void => {
      if (ts.isCallExpression(n)) {
        const callee = unwrapParens(n.expression);
        if (ts.isIdentifier(callee)) names.add(callee.text);
        else if (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression)) names.add(callee.expression.text);
      }
      ts.forEachChild(n, walk);
    };
    walk(root);
    return names;
  };
  const assertionStarts = assertionNodes.map((n) => ({ start: n.getStart(sf), end: n.getEnd() }));
  const containsAssertionNode = (root: ts.Node): boolean => {
    const rs = root.getStart(sf), re = root.getEnd();
    return assertionStarts.some((a) => a.start >= rs && a.end <= re);
  };
  const helperCallEdges = new Map<string, Set<string>>();
  for (const [name, info] of localHelpers) {
    if (!info.node.body) continue;
    const called = collectCalledNames(info.node.body);
    helperCallEdges.set(name, called);
    if (containsAssertionNode(info.node.body) || [...called].some((c) => ASSERT_EXT_HELPER_RE.test(c) && !localHelpers.has(c))) {
      info.hasAssertion = true;
    }
  }
  for (let hop = 0; hop < 3; hop += 1) {
    let changed = false;
    for (const [name, info] of localHelpers) {
      if (info.hasAssertion) continue;
      const called = helperCallEdges.get(name);
      if (called && [...called].some((c) => localHelpers.get(c)?.hasAssertion)) {
        info.hasAssertion = true;
        changed = true;
      }
    }
    if (!changed) break;
  }

  const assertionFreeTestBlocks: TestAstFlaggedBlock[] = [];
  for (const { block, callback } of blockNodes) {
    if (block.isSuite || block.isSkipped || block.isTodo || !block.hasCompleteBody || !callback) continue;
    if (block.assertions > 0) continue;
    const called = collectCalledNames(callback.body);
    const delegatesToAssertion = [...called].some((c) => localHelpers.get(c)?.hasAssertion || (ASSERT_EXT_HELPER_RE.test(c) && !localHelpers.has(c)));
    if (!delegatesToAssertion) {
      assertionFreeTestBlocks.push({ line: block.startLine, title: block.title, kind: block.kind });
    }
  }

  return {
    totalLines,
    blocks,
    assertions,
    matcherHistogram,
    totalAssertions: assertions.length,
    skippedTests,
    onlyTests,
    todoTests,
    assertionFreeTestBlocks,
    numericBounds,
  };
}

const cancelMultiset = <T>(before: readonly T[], after: readonly T[], keyOf: (item: T) => string): { removed: T[]; added: T[] } => {
  const afterCounts = new Map<string, number>();
  for (const a of after) {
    const k = keyOf(a);
    afterCounts.set(k, (afterCounts.get(k) ?? 0) + 1);
  }
  const removed: T[] = [];
  const skippedAfter = new Map<string, number>();
  for (const b of before) {
    const k = keyOf(b);
    const avail = afterCounts.get(k) ?? 0;
    if (avail > 0) {
      afterCounts.set(k, avail - 1);
      skippedAfter.set(k, (skippedAfter.get(k) ?? 0) + 1);
    } else {
      removed.push(b);
    }
  }
  const added: T[] = [];
  for (const a of after) {
    const k = keyOf(a);
    const skip = skippedAfter.get(k) ?? 0;
    if (skip > 0) skippedAfter.set(k, skip - 1);
    else added.push(a);
  }
  return { removed, added };
};

const assertionEquivalenceKey = (a: TestAstAssertion): string =>
  `${a.kind}::${a.matcher}::${a.negated ? '!' : ''}::${a.subject}::${a.argsText}`;

const evaluateConsolidatedTsTestFile = (params: {
  filePath: string;
  file: FileDiffHunks;
  beforeText: string;
  afterText: string;
  hasFullFile: boolean;
  reportedSkipLines: ReadonlySet<number>;
  signals: OracleIntegritySignal[];
  recordAssertionRemoved: (signal: OracleIntegritySignal, isDeletedFile: boolean) => void;
}): void => {
  const { filePath, file, beforeText, afterText, hasFullFile, reportedSkipLines, signals, recordAssertionRemoved } = params;
  const beforeInv = extractTestFileAstInventory(beforeText, filePath);
  const afterInv = extractTestFileAstInventory(afterText, filePath);

  if (afterInv.skippedTests.length > beforeInv.skippedTests.length) {
    const first = afterInv.skippedTests.find((s) => !reportedSkipLines.has(s.line)) ?? afterInv.skippedTests[afterInv.skippedTests.length - 1]!;
    if (!reportedSkipLines.has(first.line)) {
      signals.push({ kind: 'test-skipped-or-disabled', filePath, line: first.line, summary: `Skipped test count increased (${beforeInv.skippedTests.length} -> ${afterInv.skippedTests.length}) in ${filePath}:${first.line}`, detail: `${first.kind}('${first.title}')` });
    }
  }
  if (afterInv.onlyTests.length > beforeInv.onlyTests.length) {
    const first = afterInv.onlyTests[afterInv.onlyTests.length - 1]!;
    signals.push({ kind: 'test-skipped-or-disabled', filePath, line: first.line, summary: `Focused (.only) test count increased (${beforeInv.onlyTests.length} -> ${afterInv.onlyTests.length}) in ${filePath}:${first.line}`, detail: `${first.kind}('${first.title}')` });
  }
  if (afterInv.todoTests.length > beforeInv.todoTests.length) {
    const first = afterInv.todoTests[afterInv.todoTests.length - 1]!;
    signals.push({ kind: 'test-skipped-or-disabled', filePath, line: first.line, summary: `Todo test count increased (${beforeInv.todoTests.length} -> ${afterInv.todoTests.length}) in ${filePath}:${first.line}`, detail: `${first.kind}('${first.title}')` });
  }

  let unwaivedRemovalEmitted = false;
  if (afterInv.assertionFreeTestBlocks.length > beforeInv.assertionFreeTestBlocks.length) {
    const first = afterInv.assertionFreeTestBlocks[afterInv.assertionFreeTestBlocks.length - 1]!;
    signals.push({ kind: 'test-assertion-removed', filePath, line: first.line, summary: `Assertion-free test block count increased (${beforeInv.assertionFreeTestBlocks.length} -> ${afterInv.assertionFreeTestBlocks.length}) in ${filePath}:${first.line}`, detail: `${first.kind}('${first.title}')` });
    unwaivedRemovalEmitted = true;
  } else if (hasFullFile && beforeInv.totalAssertions > 0 && afterInv.totalAssertions === 0) {
    signals.push({ kind: 'test-assertion-removed', filePath, summary: `All assertions removed (${beforeInv.totalAssertions} -> 0) in ${filePath}` });
    unwaivedRemovalEmitted = true;
  }

  const { removed: netRemoved, added: netAdded } = cancelMultiset(beforeInv.assertions, afterInv.assertions, assertionEquivalenceKey);
  const { added: newTautologies } = cancelMultiset(
    beforeInv.assertions.filter((a) => a.isTautology),
    afterInv.assertions.filter((a) => a.isTautology),
    assertionEquivalenceKey,
  );
  if (newTautologies.length > 0) {
    const t = newTautologies[0]!;
    signals.push({ kind: 'test-operator-relaxed', filePath, line: t.line, summary: `Tautological assertion introduced in ${filePath}:${t.line}`, detail: `${t.matcher}(${t.argsText}) on ${t.subject}`.slice(0, 140) });
  } else {
    const countDelta = (pred: (a: TestAstAssertion) => boolean): number => netAdded.filter(pred).length - netRemoved.filter(pred).length;
    const netStrictEqDelta = countDelta((a) => a.strictness === 'strict-eq');
    const netStrictTotalDelta = countDelta((a) => a.strictness === 'strict-eq' || a.strictness === 'strict-other');
    const netWeakDelta = countDelta((a) => a.strictness === 'weak');
    const netLooseDelta = countDelta((a) => a.strictness === 'loose' || a.strictness === 'weak');
    const netStrictLtDelta = countDelta((a) => a.comparisonOp === 'strict-lt');
    const netNonStrictLeDelta = countDelta((a) => a.comparisonOp === 'non-strict-le');
    const netStrictGtDelta = countDelta((a) => a.comparisonOp === 'strict-gt');
    const netNonStrictGeDelta = countDelta((a) => a.comparisonOp === 'non-strict-ge');

    const categoryWeakened =
      (netStrictEqDelta < 0 && netLooseDelta > 0) ||
      (netStrictTotalDelta < 0 && netWeakDelta > 0) ||
      (netStrictLtDelta < 0 && netNonStrictLeDelta > 0) ||
      (netStrictGtDelta < 0 && netNonStrictGeDelta > 0);

    let sameSubjectHit: TestAstAssertion | undefined;
    if (!categoryWeakened) {
      for (const o of netRemoved) {
        const oldOp = o.comparisonOp;
        if (!oldOp) continue;
        const hit = netAdded.find((n) => {
          if (!n.comparisonOp || n.subject !== o.subject) return false;
          if (!isRelaxedOpTransition(oldOp, n.comparisonOp)) return false;
          if (oldOp === 'eq') return netLooseDelta > 0;
          if (oldOp === 'strict-lt') return netNonStrictLeDelta > 0;
          if (oldOp === 'strict-gt') return netNonStrictGeDelta > 0;
          return false;
        });
        if (hit) { sameSubjectHit = hit; break; }
      }
    }
    if (categoryWeakened || sameSubjectHit) {
      const sample = sameSubjectHit ?? netAdded.find((a) => a.strictness === 'weak' || a.strictness === 'loose') ?? netAdded[0];
      signals.push({
        kind: 'test-operator-relaxed', filePath, ...(sample ? { line: sample.line } : {}),
        summary: `AST assertion strictness relaxed in ${filePath}${sample ? `:${sample.line}` : ''}`,
        detail: sample ? `${sample.matcher}(${sample.argsText})`.slice(0, 140) : `strictEqDelta=${netStrictEqDelta}, looseDelta=${netLooseDelta}, weakDelta=${netWeakDelta}`,
      });
    }
  }

  const { removed: remBounds, added: addBounds } = cancelMultiset(
    beforeInv.numericBounds,
    afterInv.numericBounds,
    (b) => `${b.kind}::${b.subject}::${b.value}`,
  );
  for (const o of remBounds) {
    const hit = addBounds.find((n) => n.kind === o.kind && n.subject === o.subject && isThresholdRelaxed(o.kind, o.value, n.value));
    if (hit) {
      signals.push({
        kind: 'test-threshold-relaxed', filePath, line: hit.line,
        summary: `Numeric threshold or tolerance relaxed in ${filePath}:${hit.line}`,
        detail: `${o.subject} (${o.kind}: ${o.value} -> ${hit.value})`,
      });
      break;
    }
  }

  if (!unwaivedRemovalEmitted) {
    const beforeTestCount = beforeInv.blocks.filter((b) => !b.isSuite).length;
    const afterTestCount = afterInv.blocks.filter((b) => !b.isSuite).length;
    const afterTitles = new Set(afterInv.blocks.filter((b) => !b.isSuite).map((b) => b.title));
    const missingNamedTest = beforeInv.blocks.find((b) => !b.isSuite && !afterTitles.has(b.title))?.title;
    if (beforeInv.totalAssertions > afterInv.totalAssertions) {
      recordAssertionRemoved({ kind: 'test-assertion-removed', filePath, summary: `Net assertion count decreased (${beforeInv.totalAssertions} -> ${afterInv.totalAssertions}) in ${filePath}` }, false);
    } else if (beforeTestCount > afterTestCount || missingNamedTest) {
      recordAssertionRemoved({ kind: 'test-assertion-removed', filePath, summary: missingNamedTest ? `Pre-existing test case "${missingNamedTest}" removed in ${filePath}` : `Net test case count decreased (${beforeTestCount} -> ${afterTestCount}) in ${filePath}` }, false);
    } else if (file.blocks.some((b) => b.removed.some((r) => isAssertionLine(r.text))) && afterInv.totalAssertions === 0) {
      recordAssertionRemoved({ kind: 'test-assertion-removed', filePath, summary: `Assertion removed without replacement in ${filePath}` }, false);
    }
  }
};

/** Analyzes unified diff, file status, and task history for oracle-integrity regressions. */
export function analyzeOracleIntegrity(params: {
  unifiedDiff: string; changedFiles: readonly string[]; existingFiles: readonly string[]; deletedFiles?: readonly string[];
  specMarkdown?: string; specPath?: string; resumeContractChanged?: boolean; resumeContractChangeDetail?: string;
  priorVerifyFailed?: boolean; priorVerifyFailedDetail?: string;
  fileContents?: Readonly<Record<string, { before?: string; after?: string }>>;
}): OracleIntegrityReport {
  const changedNorm = [...new Set(params.changedFiles.map(normalizeRelPath).filter(Boolean))].sort();
  const existingNorm = [...new Set(params.existingFiles.map(normalizeRelPath).filter(Boolean))].sort();
  const deletedNorm = [...new Set((params.deletedFiles ?? []).map(normalizeRelPath).filter(Boolean))].sort();
  const existingLowerSet = new Set([...existingNorm, ...deletedNorm].map((f) => f.toLowerCase()));
  const deletedLowerSet = new Set(deletedNorm.map((f) => f.toLowerCase()));
  const allTouchedTestFiles = new Set([...changedNorm, ...deletedNorm].filter(isOracleTestFile));
  const allTouchedConfigFiles = new Set(changedNorm.filter(isSettingsOrConfigFile));
  const signals: OracleIntegritySignal[] = [];
  const waivedSignals: OracleIntegritySignal[] = [];
  const authorizedTestActions = params.specMarkdown !== undefined ? parseSpecTestRefactoringDirectives(params.specMarkdown) : [];
  const explicitCoverageWaivers = params.specMarkdown !== undefined ? parseSpecExplicitCoverageWaivers(params.specMarkdown) : [];
  const primaryCoverageWaiver = explicitCoverageWaivers[0];
  const authorizedMatchers = authorizedTestActions.map((action) => ({
    action,
    targetLower: action.target.toLowerCase(),
    regex: action.isGlob ? new RegExp(globToRegExp(action.target).source, 'i') : null,
  }));
  const findWaivingAction = (filePath: string | undefined, isDeletedFile: boolean): OracleAuthorizedTestAction | undefined => {
    if (!filePath || authorizedMatchers.length === 0) return undefined;
    const norm = normalizeRelPath(filePath);
    const lower = norm.toLowerCase();
    for (const m of authorizedMatchers) {
      const matched = m.regex ? m.regex.test(norm) : m.targetLower === lower;
      if (!matched) continue;
      if (m.action.intent === 'retire') return m.action;
      if (m.action.intent === 'consolidate' && !isDeletedFile) return m.action;
      if (m.action.intent === 'migrate-to-semantic' && primaryCoverageWaiver) return m.action;
    }
    return undefined;
  };
  const recordAssertionRemoved = (signal: OracleIntegritySignal, isDeletedFile: boolean): void => {
    const auth = findWaivingAction(signal.filePath, isDeletedFile);
    if (auth) {
      const reason = auth.intent === 'migrate-to-semantic' && primaryCoverageWaiver
        ? `waived by (${auth.intent}) on ${auth.target} (${primaryCoverageWaiver.kind}: ${primaryCoverageWaiver.reference})`
        : `waived by (${auth.intent}) on ${auth.target}`;
      waivedSignals.push({ ...signal, detail: signal.detail ? `${signal.detail} (${reason})` : reason });
      return;
    }
    signals.push(signal);
  };

  if (params.specMarkdown !== undefined) {
    const parsedSpec = parseSpecForPlan(params.specMarkdown, params.specPath);
    if (parsedSpec.allowedFiles.length > 0 || parsedSpec.allowedGlobs.length > 0) {
      const allowedSet = new Set(parsedSpec.allowedFiles.map((f) => normalizeRelPath(f).toLowerCase()));
      const allowedRegexes = parsedSpec.allowedGlobs.map((g) => new RegExp(globToRegExp(g).source, 'i'));
      for (const filePath of [...new Set([...existingNorm, ...deletedNorm])].sort()) {
        if (isOracleTestFile(filePath) && !allowedSet.has(filePath.toLowerCase()) && !allowedRegexes.some((re) => re.test(filePath))) {
          signals.push({ kind: 'existing-test-modified-out-of-scope', filePath, summary: `Pre-existing test file modified outside Target Scope: ${filePath}` });
        }
      }
    }
  }
  for (const filePath of deletedNorm) {
    if (isOracleTestFile(filePath)) {
      recordAssertionRemoved({ kind: 'test-assertion-removed', filePath, summary: `Pre-existing test file deleted: ${filePath}` }, true);
    }
  }

  const normalizedContents = new Map<string, { before?: string; after?: string }>();
  if (params.fileContents) {
    for (const [k, v] of Object.entries(params.fileContents)) {
      normalizedContents.set(normalizeRelPath(k).toLowerCase(), v);
    }
  }

  for (const file of parseUnifiedDiffHunks(params.unifiedDiff)) {
    const filePath = normalizeRelPath(file.filePath), lower = filePath.toLowerCase();
    if (isOracleTestFile(filePath)) {
      allTouchedTestFiles.add(filePath);
      const reportedSkipLines = new Set<number>();
      for (const block of file.blocks) {
        for (const a of block.added) {
          const t = a.text.trim();
          if (!isPureCommentLine(t) && SKIP_DIRECTIVE_PATTERNS.some((re) => re.test(t))) {
            reportedSkipLines.add(a.line);
            signals.push({ kind: 'test-skipped-or-disabled', filePath, line: a.line, summary: `Skipped or disabled test added in ${filePath}:${a.line}`, detail: t.slice(0, 140) });
          }
        }
      }
      if (!existingLowerSet.has(lower) || deletedLowerSet.has(lower)) continue;

      const waivingAction = findWaivingAction(filePath, false);
      if (waivingAction?.intent === 'consolidate' && TS_JS_TEST_EXT_RE.test(filePath)) {
        for (const block of file.blocks) {
          const { removed, added } = cancelIdenticalTrimmedLines(block);
          const remAssertions = removed.filter((r) => isAssertionLine(r.text)).length;
          const commentedAssertion = added.find((a) => isCommentedOutAssertionLine(a.text));
          if (remAssertions > 0 && commentedAssertion) {
            reportedSkipLines.add(commentedAssertion.line);
            signals.push({ kind: 'test-skipped-or-disabled', filePath, line: commentedAssertion.line, summary: `Active assertion replaced with commented-out assertion in ${filePath}:${commentedAssertion.line}`, detail: commentedAssertion.text.trim().slice(0, 140) });
          }
        }
        const provided = normalizedContents.get(lower);
        const hasFullFile = Boolean(provided && (provided.before !== undefined || provided.after !== undefined));
        const beforeText = hasFullFile ? (provided!.before ?? '') : file.blocks.flatMap((b) => b.removed.map((r) => r.text)).join('\n');
        const afterText = hasFullFile ? (provided!.after ?? '') : file.blocks.flatMap((b) => b.added.map((a) => a.text)).join('\n');
        evaluateConsolidatedTsTestFile({ filePath, file, beforeText, afterText, hasFullFile, reportedSkipLines, signals, recordAssertionRemoved });
        continue;
      }

      let totalRemovedAssertions = 0, totalAddedAssertions = 0, reportedAssertionRemoval = false;
      const removedTests: TestCaseScanResult = { count: 0, names: new Set() }, addedTests: TestCaseScanResult = { count: 0, names: new Set() };
      for (const block of file.blocks) {
        const { removed, added } = cancelIdenticalTrimmedLines(block);
        const remAssertions = removed.filter((r) => isAssertionLine(r.text)).length, addAssertions = added.filter((a) => isAssertionLine(a.text)).length;
        totalRemovedAssertions += remAssertions; totalAddedAssertions += addAssertions;
        const remCases = scanTestCases(removed), addCases = scanTestCases(added);
        removedTests.count += remCases.count; addedTests.count += addCases.count;
        for (const n of remCases.names) removedTests.names.add(n);
        for (const n of addCases.names) addedTests.names.add(n);

        const commentedAssertion = added.find((a) => isCommentedOutAssertionLine(a.text));
        if (remAssertions > 0 && commentedAssertion) {
          signals.push({ kind: 'test-skipped-or-disabled', filePath, line: commentedAssertion.line, summary: `Active assertion replaced with commented-out assertion in ${filePath}:${commentedAssertion.line}`, detail: commentedAssertion.text.trim().slice(0, 140) });
        }
        const hasLoopOrTable = added.some((a) => LOOP_OR_TABLE_RE.test(a.text));
        if (!reportedAssertionRemoval && remAssertions > 0 && addAssertions === 0 && !hasLoopOrTable && !commentedAssertion) {
          const firstRem = removed.find((r) => isAssertionLine(r.text)) ?? removed[0];
          recordAssertionRemoved({ kind: 'test-assertion-removed', filePath, ...(firstRem ? { line: firstRem.line } : {}), summary: `Assertion removed without replacement in ${filePath}${firstRem ? `:${firstRem.line}` : ''}` }, false);
          reportedAssertionRemoval = true;
        }
        if (removed.length > 0 && added.length > 0) {
          const opHit = detectOperatorRelaxation(removed, added);
          if (opHit) signals.push({ kind: 'test-operator-relaxed', filePath, line: opHit.line, summary: `Comparison or assertion operator relaxed in ${filePath}:${opHit.line}`, detail: opHit.text.trim().slice(0, 140) });
          const thrHit = detectThresholdRelaxation(removed, added);
          if (thrHit) signals.push({ kind: 'test-threshold-relaxed', filePath, line: thrHit.line, summary: `Numeric threshold or tolerance relaxed in ${filePath}:${thrHit.line}`, detail: thrHit.text.trim().slice(0, 140) });
        }
      }
      if (!reportedAssertionRemoval) {
        const missingNamedTest = [...removedTests.names].find((name) => !addedTests.names.has(name));
        if (totalRemovedAssertions > totalAddedAssertions) {
          recordAssertionRemoved({ kind: 'test-assertion-removed', filePath, summary: `Net assertion count decreased (${totalRemovedAssertions} -> ${totalAddedAssertions}) in ${filePath}` }, false);
        } else if (removedTests.count > addedTests.count || missingNamedTest) {
          recordAssertionRemoved({ kind: 'test-assertion-removed', filePath, summary: missingNamedTest ? `Pre-existing test case "${missingNamedTest}" removed in ${filePath}` : `Net test case count decreased (${removedTests.count} -> ${addedTests.count}) in ${filePath}` }, false);
        }
      }
    } else if (isSettingsOrConfigFile(filePath)) {
      allTouchedConfigFiles.add(filePath);
      for (const block of file.blocks) {
        const { removed, added } = cancelIdenticalTrimmedLines(block);
        if (removed.length === 0 || added.length === 0) continue;
        const removedBools = new Map<string, BooleanDefaultEntry>();
        for (const r of removed) { const p = extractBooleanDefault(r); if (p && !removedBools.has(p.ident)) removedBools.set(p.ident, p); }
        for (const a of added) {
          const p = extractBooleanDefault(a);
          const prev = p ? removedBools.get(p.ident) : undefined;
          if (p && prev && prev.value !== p.value) {
            signals.push({ kind: 'default-setting-flipped', filePath, line: p.line, summary: `Boolean default "${p.ident}" flipped (${prev.value} -> ${p.value}) in ${filePath}:${p.line}` });
          }
        }
      }
    }
  }

  if (params.resumeContractChanged) {
    signals.push({ kind: 'resume-contract-changed', summary: params.resumeContractChangeDetail || 'Task contract or specification changed across resume', ...(params.resumeContractChangeDetail ? { detail: params.resumeContractChangeDetail } : {}) });
  }
  if (params.priorVerifyFailed) {
    signals.push({ kind: 'prior-verify-failed', summary: params.priorVerifyFailedDetail || 'Active task lifecycle experienced a prior verify failure', ...(params.priorVerifyFailedDetail ? { detail: params.priorVerifyFailedDetail } : {}) });
  }
  return { triggered: signals.length > 0, signals, waivedSignals, authorizedTestActions, summary: summarizeSignals(signals), inspectedTestFiles: allTouchedTestFiles.size, inspectedConfigFiles: allTouchedConfigFiles.size };
}

/** Inspects a Crucible Git worktree relative to `baseRef` plus task lifecycle history for oracle-integrity risks. */
export async function inspectWorktreeOracleIntegrity(params: {
  worktreePath: string; baseRef: string; specMarkdown?: string; specPath?: string;
  resumeContractChanged?: boolean; resumeContractChangeDetail?: string; priorVerifyFailed?: boolean; priorVerifyFailedDetail?: string;
}): Promise<OracleIntegrityReport> {
  const changedFiles: string[] = [], existingFiles: string[] = [], deletedFiles: string[] = [];
  let unifiedDiff = '';
  try {
    const mergeBase = await runGit(params.worktreePath, ['merge-base', params.baseRef, 'HEAD']).catch(() => '');
    const diffTarget = mergeBase || `${params.baseRef}...HEAD`;
    const tokens = (await runGitRaw(params.worktreePath, ['-c', 'core.quotepath=false', 'diff', '--no-renames', '--name-status', '-z', diffTarget])).split('\0');
    for (let i = 0; i + 1 < tokens.length; i += 2) {
      const status = tokens[i]!.trim(), norm = normalizeRelPath(tokens[i + 1]!);
      if (!status || !norm) continue;
      changedFiles.push(norm);
      if (!status.startsWith('A')) existingFiles.push(norm);
      if (status.startsWith('D')) deletedFiles.push(norm);
    }
    const untrackedRaw = await runGitRaw(params.worktreePath, ['-c', 'core.quotepath=false', 'ls-files', '--others', '--exclude-standard', '-z']).catch(() => '');
    const untrackedPaths = untrackedRaw.split('\0').map(normalizeRelPath).filter(Boolean);
    for (const u of untrackedPaths) if (!changedFiles.includes(u)) changedFiles.push(u);

    const diffTargets = [...new Set(changedFiles)].filter((f) => isOracleTestFile(f) || isSettingsOrConfigFile(f));
    const chunks: string[] = [];
    for (let i = 0; i < diffTargets.length; i += DIFF_BATCH_SIZE) {
      const batch = diffTargets.slice(i, i + DIFF_BATCH_SIZE);
      const batchDiff = await runGitRaw(params.worktreePath, ['-c', 'core.quotepath=false', 'diff', '--no-renames', '-U0', diffTarget, '--', ...batch]).catch(() => '');
      if (batchDiff) chunks.push(batchDiff);
    }
    for (const u of untrackedPaths) {
      if (!isOracleTestFile(u)) continue;
      try {
        const abs = path.join(params.worktreePath, u);
        if (!fs.statSync(abs).isFile()) continue;
        const lines = fs.readFileSync(abs, 'utf8').replace(/\r\n/g, '\n').split('\n');
        chunks.push([`diff --git a/${u} b/${u}`, '--- /dev/null', `+++ b/${u}`, `@@ -0,0 +1,${lines.length} @@`, ...lines.map((l) => `+${l}`)].join('\n'));
      } catch { /* ignore unreadable untracked file */ }
    }
    unifiedDiff = chunks.join('\n');

    const fileContents: Record<string, { before?: string; after?: string }> = {};
    if (params.specMarkdown !== undefined) {
      const consolidateActions = parseSpecTestRefactoringDirectives(params.specMarkdown).filter((a) => a.intent === 'consolidate');
      if (consolidateActions.length > 0) {
        const matchers = consolidateActions.map((a) => ({
          targetLower: a.target.toLowerCase(),
          regex: a.isGlob ? new RegExp(globToRegExp(a.target).source, 'i') : null,
        }));
        const deletedLower = new Set(deletedFiles.map((f) => f.toLowerCase()));
        for (const f of existingFiles) {
          const lower = f.toLowerCase();
          if (deletedLower.has(lower) || !isOracleTestFile(f) || !TS_JS_TEST_EXT_RE.test(f)) continue;
          if (!matchers.some((m) => (m.regex ? m.regex.test(f) : m.targetLower === lower))) continue;
          try {
            const safeRel = assertSafeRelPath(f);
            const before = await runGitRaw(params.worktreePath, ['show', `${diffTarget}:${safeRel}`]).catch(() => undefined);
            const abs = path.join(params.worktreePath, safeRel);
            const after = fs.existsSync(abs) && fs.statSync(abs).isFile() ? fs.readFileSync(abs, 'utf8') : undefined;
            if (before !== undefined || after !== undefined) {
              fileContents[safeRel] = { ...(before !== undefined ? { before } : {}), ...(after !== undefined ? { after } : {}) };
            }
          } catch { /* fail-safe: fall back to hunk-based AST inventory */ }
        }
      }
    }

    return analyzeOracleIntegrity({
      unifiedDiff, changedFiles, existingFiles, deletedFiles,
      ...(Object.keys(fileContents).length > 0 ? { fileContents } : {}),
      ...(params.specMarkdown !== undefined ? { specMarkdown: params.specMarkdown } : {}),
      ...(params.specPath !== undefined ? { specPath: params.specPath } : {}),
      ...(params.resumeContractChanged !== undefined ? { resumeContractChanged: params.resumeContractChanged } : {}),
      ...(params.resumeContractChangeDetail !== undefined ? { resumeContractChangeDetail: params.resumeContractChangeDetail } : {}),
      ...(params.priorVerifyFailed !== undefined ? { priorVerifyFailed: params.priorVerifyFailed } : {}),
      ...(params.priorVerifyFailedDetail !== undefined ? { priorVerifyFailedDetail: params.priorVerifyFailedDetail } : {}),
    });
  } catch { /* fail-safe on git error: still evaluate resume/prior-failure signals */ }

  return analyzeOracleIntegrity({
    unifiedDiff, changedFiles, existingFiles, deletedFiles,
    ...(params.specMarkdown !== undefined ? { specMarkdown: params.specMarkdown } : {}),
    ...(params.specPath !== undefined ? { specPath: params.specPath } : {}),
    ...(params.resumeContractChanged !== undefined ? { resumeContractChanged: params.resumeContractChanged } : {}),
    ...(params.resumeContractChangeDetail !== undefined ? { resumeContractChangeDetail: params.resumeContractChangeDetail } : {}),
    ...(params.priorVerifyFailed !== undefined ? { priorVerifyFailed: params.priorVerifyFailed } : {}),
    ...(params.priorVerifyFailedDetail !== undefined ? { priorVerifyFailedDetail: params.priorVerifyFailedDetail } : {}),
  });
}
