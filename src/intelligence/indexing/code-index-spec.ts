import * as path from 'node:path';
import { isSupportedSourceFile } from './code-index-parser.js';
import { globToRegExp } from '../../config.js';

export type SpecSpecificity = 'concrete' | 'abstract';
export interface UnparsedForbiddenLine {
  line: number;
  text: string;
}
export interface ParsedSpecContext {
  title: string; slug: string; feature?: string;
  allowedFiles: string[]; allowedGlobs: string[]; forbiddenPaths: string[]; forbiddenGlobs: string[];
  targetHints: string[]; identifiers: string[]; testHints: string[]; keywords: string[];
  specificity: SpecSpecificity;
}

const KNOWN_EXT_PATTERN = '(?:ts|tsx|js|mjs|cjs|jsx|cs|sln|csproj|props|tscn|tres|gdshader|gdshaderinc|py|md|json|ya?ml|toml|css|html|sql|sh|ps1)';
const KNOWN_FILE_EXT_RE = new RegExp(`\\.${KNOWN_EXT_PATTERN}$`, 'i');
const KNOWN_ROOT_DOTFILE_PATTERN = '\\.(?:gitattributes|gitignore|gitmodules|gitkeep|editorconfig|npmrc|yarnrc|nvmrc|node-version|python-version|tool-versions|prettierrc|prettierignore|eslintrc|eslintignore|stylelintrc|dockerignore|vscodeignore|browserslistrc|clang-format|clang-tidy|mailmap|htaccess|env(?:\\.[A-Za-z0-9_-]+)*)';
const KNOWN_ROOT_DOTFILE_RE = new RegExp(`^${KNOWN_ROOT_DOTFILE_PATTERN}$`, 'i');
const PLAIN_PATH_TOKEN_RE = new RegExp(
  `(?:^|[\\s(,（【「『、。])([A-Za-z0-9_.*?-]+(?:\\/[A-Za-z0-9_.{}*?-]*)+|${KNOWN_ROOT_DOTFILE_PATTERN}|[A-Za-z0-9_.-]+\\.[A-Za-z0-9]+)(?=\\.*(?:$|[\\s),:;）】」』、。]))`,
  'gi',
);
const TEST_FILE_RE = /(?:^|\/)(?:tests?|__tests__)\/|\.(?:test|spec)\.[a-z]+$|Tests?\.[a-z]+$/i;
const HINT_IGNORED_PATH_PREFIXES = ['.crucible-runtime/', 'evidences/', 'documents/'];
const isHintIgnoredPath = (p: string): boolean => {
  const lower = p.toLowerCase();
  return HINT_IGNORED_PATH_PREFIXES.some((pre) => lower.startsWith(pre));
};
const normalizeSectionLabel = (raw: string): string =>
  raw
    .trim()
    .replace(/^\d+(?:\.\d+)*[.)]?\s*/, '')
    .replace(/[:：]+\s*$/, '')
    .replace(/\s*[（(][^()（）]*[)）]\s*$/, '')
    .replace(/[:：]+\s*$/, '')
    .trim();
const FORBIDDEN_SECTION_RE = /^(?:strictly\s+forbidden(?:\s+(?:edits|files|paths|targets|globs|changes))?|do\s+not\s+(?:modify|edit|touch)|out\s+of\s+scope|forbidden(?:\s+(?:files|paths|targets|globs|edits))?|変更禁止|編集禁止|変更不可|編集不可|厳禁事項|変更対象外|編集対象外|スコープ外)$/i;
const ALLOWED_SECTION_RE = /^scope$|\b(?:allowed\s+files|target\s+scope|target\s+files|files\s+to\s+modify)\b|編集許可(?:ファイル)?|変更許可(?:ファイル)?|許可ファイル|編集対象(?:ファイル)?(?!外)|修正対象(?:ファイル)?|対象ファイル|変更対象(?!外)/i;
const FORBIDDEN_LINE_RE = /\b(?:(?:do\s+not|don['’]t|must\s+not|mustn['’]t|never(?:\s+not)?)\s+(?:modify|edit|touch|alter)|(?:do\s+not|don['’]t)\s+write|zero\s+edits?\s+to|strictly\s+forbidden|out\s+of\s+scope)\b|(?:変更|編集|修正)(?:禁止|不可|しない(?:こと)?)|触らない(?:こと)?|手を加えない(?:こと)?|書き換えない(?:こと)?/i;
const CONTENT_OR_ADDITION_ONLY_RE = /に\s*新規.*(?:追加|作成)(?:しない|禁止|不可)|内に.*(?:(?:記載|記述)(?:しない|禁止|不可)|(?:含め|書か|入れ)ない)|\b(?:do\s+not|don['’]t|must\s+not|mustn['’]t|never)\s+(?:add\s+new|create\s+new|mention|write|include|embed)\b/i;
const FORBIDDEN_MODIFY_VERB_RE = /\b(?:(?:do\s+not|don['’]t|must\s+not|mustn['’]t|never(?:\s+not)?)\s+(?:modify|edit|touch|alter)|zero\s+edits?\s+to|strictly\s+forbidden|out\s+of\s+scope)\b|(?:変更|編集|修正)(?:禁止|不可|しない(?:こと)?)|変更せず|触らない(?:こと)?|手を加えない(?:こと)?|書き換えない(?:こと)?/i;
const UNPARSED_FORBIDDEN_VERB_RE = /\b(?:(?:do\s+not|don['’]t|must\s+not|mustn['’]t|never(?:\s+not)?)\s+(?:modify|edit|touch|alter)|zero\s+edits?\s+to|strictly\s+forbidden)\b|(?:変更|編集|修正)(?:禁止|不可|しない(?:こと)?)|触らない(?:こと)?|手を加えない(?:こと)?|書き換えない(?:こと)?/i;
const PATHLESS_KEEP_LEAVE_RE = /\b(?:keep|leave)\s+[^.!?;。！？]{0,80}\b(?:files?|modules?|directories|folders?|shaders?|migrations?|fixtures?|snapshots?|scripts?)\b[^.!?;。！？]{0,40}\b(?:intact|untouched|unchanged)\b/i;
const KEEP_LEAVE_PATH_TOKEN = `(?:` +
  `\`(?:[^\`\\r\\n\\s]*[\\\\/*?][^\`\\r\\n\\s]*|[^\`\\r\\n\\s]*\\.${KNOWN_EXT_PATTERN}|${KNOWN_ROOT_DOTFILE_PATTERN})\`` +
  `|[A-Za-z0-9_.*?-]+(?:\\/[A-Za-z0-9_.{}*?-]*)+` +
  `|[A-Za-z0-9_.*?-]*[*?][A-Za-z0-9_.{}*?-]*` +
  `|${KNOWN_ROOT_DOTFILE_PATTERN}` +
  `|[A-Za-z0-9_.-]+\\.${KNOWN_EXT_PATTERN}` +
`)`;
const KEEP_LEAVE_CLAUSE_PATTERN = `\\b(?:keep|leave)\\s+(?:(?:all|any|the|core|other|existing)\\s+){0,2}${KEEP_LEAVE_PATH_TOKEN}(?:(?:\\s*,\\s*(?:(?:and|or)\\s+)?|\\s+(?:and|or)\\s+|\\s*&\\s*)${KEEP_LEAVE_PATH_TOKEN})*\\s+(?:intact|untouched|unchanged)\\b`;
const KEEP_LEAVE_FILE_FORBIDDEN_RE = new RegExp(KEEP_LEAVE_CLAUSE_PATTERN, 'i');
const KEEP_LEAVE_FILE_FORBIDDEN_GLOBAL_RE = new RegExp(KEEP_LEAVE_CLAUSE_PATTERN, 'gi');
const STANDALONE_BOLD_LABEL_RE = /^((?:[-*]|\d+[.)])\s*)?\*\*([^*:：]+)[:：]?\*\*[:：]?\s*$/;
const EXCEPTION_SPLIT_RE = /\b(?:other\s+than|except(?:\s+for)?|apart\s+from)\b|以外の?|を除[いく]/i;
const CLI_CMD_RE = /^(?:crucible|npm|npx|node|git|vitest|tsc|dotnet|python|pytest)(?:\s|$)/i;

const SPEC_STOPWORDS = new Set([
  'specification', 'feature', 'complexity', 'model', 'goal', 'target', 'scope', 'acceptance',
  'criteria', 'observable', 'invariants', 'standard', 'simple', 'complex', 'overview', 'details',
  'notes', 'example', 'examples', 'output', 'input', 'return', 'returns', 'string', 'number',
  'boolean', 'object', 'array', 'undefined', 'null', 'true', 'false', 'void', 'default',
  'optional', 'required', 'export', 'import', 'const', 'class', 'interface', 'type', 'enum',
  'function', 'async', 'await', 'error', 'should', 'must', 'with', 'from', 'that', 'this',
  'when', 'where', 'which', 'into', 'only', 'also', 'each', 'both', 'none',
]);

function addUnique(list: string[], seen: Set<string>, value: string): void {
  if (value && !seen.has(value)) { seen.add(value); list.push(value); }
}

function expandBraceGlobs(token: string): string[] {
  const m = /^([^{}]*)\{([^{}]+)\}([^{}]*)$/.exec(token);
  return m ? m[2]!.split(',').map((part) => `${m[1]}${part.trim()}${m[3]}`).filter(Boolean) : [token];
}

function normalizeCandidatePath(raw: string): string | null {
  let p = raw.trim().replace(/^['"`(\[<（【「『、。]+|[)'"`\]>,:;）】」』、。]+$/g, '').replace(/\\/g, '/');
  if (!p || p.includes('<') || p.includes('>') || /^(?:https?:\/\/|res:\/\/)/i.test(p)) return null;
  p = p.replace(/^(?:\.\/)+/, '').replace(/^\/+/, '');
  if (!p) return null;
  if (/(?:^|\/)\.\.(?:\/|$)/.test(p)) return null;
  p = p.replace(/\.+$/, '');
  if (!p || /^(?:\.crucible-runtime|\.git)(?:\/|$)/i.test(p)) return null;
  const isKnownDotfile = KNOWN_ROOT_DOTFILE_RE.test(p);
  if (!isKnownDotfile && /^\.(?:[A-Za-z0-9]+|(?:test|spec)\.[A-Za-z0-9]+)$/i.test(p)) return null;
  if (/^[?*]+$/.test(p) || /^[A-Za-z_][A-Za-z0-9_]*\?$/.test(p)) return null;
  if (!(p.includes('/') || p.includes('*') || p.includes('?') || KNOWN_FILE_EXT_RE.test(p) || isKnownDotfile) || /^[\d./]+$/.test(p)) return null;
  return p.endsWith('/') ? `${p}**` : p;
}

function extractPathTokens(line: string): string[] {
  const out: string[] = [], seen = new Set<string>(), rawTokens: string[] = [];
  for (const m of line.matchAll(/`([^`\r\n]+)`/g)) {
    const inner = m[1]!.trim();
    if (!CLI_CMD_RE.test(inner)) rawTokens.push(...inner.split(/\s+/));
  }
  const plain = line.replace(/`[^`\r\n]+`/g, ' ');
  for (const m of plain.matchAll(PLAIN_PATH_TOKEN_RE)) rawTokens.push(m[1]!);
  for (const raw of rawTokens) for (const exp of expandBraceGlobs(raw)) {
    const norm = normalizeCandidatePath(exp);
    if (norm) addUnique(out, seen, norm);
  }
  return out;
}

const isForbiddenTarget = (p: string, fPaths: string[], fGlobs: string[]): boolean => {
  const lower = p.toLowerCase();
  return (
    fPaths.some((fp) => {
      const fLower = fp.toLowerCase();
      return fLower === lower || (!fLower.includes('/') && lower.endsWith(`/${fLower}`));
    }) ||
    fGlobs.some((g) => new RegExp(globToRegExp(g).source, 'i').test(p))
  );
};

function extractIdentifiersFromLine(line: string, out: string[], seen: Set<string>): void {
  const pushIdent = (tok: string): void => {
    if (tok.length >= 3 && !tok.includes('-') && !CLI_CMD_RE.test(tok) && !SPEC_STOPWORDS.has(tok.toLowerCase()) && !/^\d+$/.test(tok)) addUnique(out, seen, tok);
  };
  for (const m of line.matchAll(/`([^`\r\n]+)`/g)) {
    const span = m[1]!.trim();
    if (!span || CLI_CMD_RE.test(span) || span.startsWith('--') || span.includes('/') || span.includes('*') || KNOWN_FILE_EXT_RE.test(span) || KNOWN_ROOT_DOTFILE_RE.test(span)) continue;
    if (/^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*$/.test(span)) pushIdent(span);
    else for (const id of span.matchAll(/\b[A-Za-z_][A-Za-z0-9_]{2,}(?:\.[A-Za-z_][A-Za-z0-9_]+)*\b/g)) pushIdent(id[0]);
  }
  const plain = line.replace(/`[^`\r\n]+`/g, ' ');
  for (const m of plain.matchAll(/\b[A-Za-z_][A-Za-z0-9_]*\.[A-Za-z_][A-Za-z0-9_.]*\b/g)) {
    const isDotfileMatch = (m.index ?? 0) > 0 && plain[m.index! - 1] === '.' && KNOWN_ROOT_DOTFILE_RE.test(`.${m[0]}`);
    if (!KNOWN_FILE_EXT_RE.test(m[0]) && !isDotfileMatch) pushIdent(m[0]);
  }
  if (/^\s*#{1,6}\s+/.test(line) || /\*\*[^*]+\*\*/.test(line)) {
    const scope = /^\s*#{1,6}\s+/.test(plain) ? plain : Array.from(plain.matchAll(/\*\*([^*]+)\*\*/g), (x) => x[1]).join(' ');
    for (const m of scope.matchAll(/\b(?:[A-Z][a-z0-9]+[A-Z][A-Za-z0-9]*|[A-Za-z]+(?:_[A-Za-z0-9]+)+|[A-Z][A-Z0-9_]{2,})\b/g)) pushIdent(m[0]);
  }
}

export const CONTEXT_FOCUS_ENTRY = /^- `([^`]+)`(?:\s*\|\s*(\S+))?$/;

export function parseSpecForPlan(markdown: string, specPath?: string): ParsedSpecContext {
  let inFocus = false;
  let inFence = false, title = '', slug = '', feature: string | undefined;
  let headingMode: 'normal' | 'allowed' | 'forbidden' = 'normal';
  let subSectionMode: { mode: 'allowed' | 'forbidden'; indent: number; numberedHeading?: boolean } | null = null;
  const allowedFiles: string[] = [], allowedGlobs: string[] = [], forbiddenPaths: string[] = [], forbiddenGlobs: string[] = [];
  const rawHints: string[] = [], identifiers: string[] = [], keywords: string[] = [];
  const seenAF = new Set<string>(), seenAG = new Set<string>(), seenFP = new Set<string>(), seenFG = new Set<string>();
  const seenHints = new Set<string>(), seenId = new Set<string>(), seenKw = new Set<string>();

  const pushPath = (p: string, target: 'allowed' | 'forbidden'): void => {
    const isGlob = p.includes('*') || p.includes('?');
    if (target === 'forbidden') addUnique(isGlob ? forbiddenGlobs : forbiddenPaths, isGlob ? seenFG : seenFP, p);
    else addUnique(isGlob ? allowedGlobs : allowedFiles, isGlob ? seenAG : seenAF, p);
  };

  for (const rawLine of markdown.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (/^(?:```|~~~)/.test(trimmed)) { inFence = !inFence; continue; }
    if (inFence) continue;

    const hM = /^(#{1,6})\s+(.+)$/.exec(trimmed);
    if (hM) {
      inFocus = rawLine.trimEnd() === '## Context Focus';
      subSectionMode = null;
      const heading = hM[2]!.trim();
      if (hM[1] === '#' && !title) {
        title = heading;
        const specSlugM = /^(?:Specification|Spec):\s*`?([a-z0-9]+(?:-[a-z0-9]+)*)`?$/i.exec(heading);
        if (specSlugM && !slug) slug = specSlugM[1]!.toLowerCase();
      }
      const normHeading = normalizeSectionLabel(heading);
      headingMode = FORBIDDEN_SECTION_RE.test(normHeading) ? 'forbidden' : ALLOWED_SECTION_RE.test(normHeading) ? 'allowed' : 'normal';
      extractIdentifiersFromLine(rawLine, identifiers, seenId);
      continue;
    }

    const metaM = /^[-*]\s+\*\*([^*:：]+)[:：]?\*\*[:：]?\s*(.+)$/.exec(trimmed);
    const metaKey = metaM?.[1]?.trim().toLowerCase();
    if (metaM && (metaKey === 'slug' || metaKey === 'feature' || metaKey === 'complexity' || metaKey === 'model' || metaKey === 'kind' || metaKey === 'depends-on' || metaKey === 'rubrics' || metaKey === 'effort')) {
      const metaVal = metaM[2]!.trim().replace(/^`+|`+$/g, '');
      if (metaKey === 'slug') slug = metaVal.toLowerCase();
      else if (metaKey === 'feature' && !feature) feature = metaVal;
      continue;
    }

    // Focus entries must not create implicit targets or bias fallback test discovery.
    if (inFocus && CONTEXT_FOCUS_ENTRY.test(rawLine.trimEnd())) continue;
    const indent = rawLine.length - rawLine.trimStart().length;
    if (
      trimmed &&
      subSectionMode !== null &&
      indent <= subSectionMode.indent &&
      !(subSectionMode.numberedHeading && indent === subSectionMode.indent && /^[-*]\s/.test(trimmed))
    ) {
      subSectionMode = null;
    }
    const boldSubM = /^((?:[-*]|\d+[.)])\s*)?\*\*([^*:：]+)[:：]?\*\*[:：]?(.*)$/.exec(trimmed);
    if (boldSubM) {
      const prefix = boldSubM[1] ?? '';
      const label = normalizeSectionLabel(boldSubM[2]!);
      const trailing = boldSubM[3]!.trim();
      const hasListPrefix = prefix.length > 0;
      const hasTrailingText = trailing.length > 0;
      if (FORBIDDEN_SECTION_RE.test(label)) {
        subSectionMode = {
          mode: 'forbidden',
          indent: !hasListPrefix && !hasTrailingText ? -1 : indent,
          ...(/^\d+[.)]/.test(prefix) && !hasTrailingText ? { numberedHeading: true } : {}),
        };
      } else if (ALLOWED_SECTION_RE.test(label)) {
        subSectionMode = {
          mode: 'allowed',
          indent: !hasListPrefix && !hasTrailingText ? -1 : indent,
          ...(/^\d+[.)]/.test(prefix) && !hasTrailingText ? { numberedHeading: true } : {}),
        };
      } else if (!hasListPrefix && !hasTrailingText) {
        subSectionMode = null;
      }
    }

    const effectiveMode = subSectionMode?.mode ?? headingMode;
    const plainLine = trimmed.replace(/\*\*|__/g, '');
    const isForbiddenLine = effectiveMode === 'forbidden' || FORBIDDEN_LINE_RE.test(plainLine);
    if (isForbiddenLine) {
      if (CONTENT_OR_ADDITION_ONLY_RE.test(plainLine) && !FORBIDDEN_MODIFY_VERB_RE.test(plainLine) && !KEEP_LEAVE_FILE_FORBIDDEN_RE.test(plainLine)) continue;
      const [beforeEx, afterEx] = trimmed.split(EXCEPTION_SPLIT_RE, 2);
      for (const p of extractPathTokens(beforeEx ?? trimmed)) pushPath(p, 'forbidden');
      if (afterEx) {
        for (const p of extractPathTokens(afterEx)) {
          if (isSupportedSourceFile(p) && !isHintIgnoredPath(p)) addUnique(rawHints, seenHints, p);
        }
      }
    } else {
      const [beforeEx, afterEx] = trimmed.split(EXCEPTION_SPLIT_RE, 2);
      const plainBeforeEx = (beforeEx ?? trimmed).replace(/\*\*|__/g, '');
      const keepLeaveMatches = Array.from(plainBeforeEx.matchAll(KEEP_LEAVE_FILE_FORBIDDEN_GLOBAL_RE));
      let remainderLine = beforeEx ?? trimmed;
      if (keepLeaveMatches.length > 0) {
        for (const km of keepLeaveMatches) {
          for (const p of extractPathTokens(km[0])) pushPath(p, 'forbidden');
        }
        remainderLine = plainBeforeEx.replace(KEEP_LEAVE_FILE_FORBIDDEN_GLOBAL_RE, ' ');
      }
      for (const p of extractPathTokens(remainderLine)) {
        if (effectiveMode === 'allowed') pushPath(p, 'allowed');
        if (isSupportedSourceFile(p) && !isHintIgnoredPath(p)) addUnique(rawHints, seenHints, p);
      }
      if (afterEx) {
        for (const p of extractPathTokens(afterEx)) {
          if (isSupportedSourceFile(p) && !isHintIgnoredPath(p)) addUnique(rawHints, seenHints, p);
        }
      }
      extractIdentifiersFromLine(rawLine, identifiers, seenId);
    }
  }

  if (!slug && specPath) slug = path.basename(specPath, path.extname(specPath));
  const targetHints: string[] = [], testHints: string[] = [], seenTH = new Set<string>(), seenTest = new Set<string>();
  for (const p of [...allowedFiles, ...rawHints]) {
    if (isForbiddenTarget(p, forbiddenPaths, forbiddenGlobs)) continue;
    if (isSupportedSourceFile(p) && !isHintIgnoredPath(p)) addUnique(targetHints, seenTH, p);
    if (TEST_FILE_RE.test(p) && !isHintIgnoredPath(p)) addUnique(testHints, seenTest, p);
  }
  for (const id of identifiers) {
    for (const part of id.split('.')) {
      if (part.length >= 3 && !SPEC_STOPWORDS.has(part.toLowerCase())) addUnique(keywords, seenKw, part);
      if (keywords.length >= 60) break;
    }
    if (keywords.length >= 60) break;
  }
  for (const m of `${title} ${slug}`.matchAll(/\b[A-Za-z_][A-Za-z0-9_]{2,}\b/g)) {
    if (keywords.length >= 60) break;
    if (!SPEC_STOPWORDS.has(m[0].toLowerCase())) addUnique(keywords, seenKw, m[0]);
  }
  const specificity: SpecSpecificity = allowedFiles.length > 0 || allowedGlobs.length > 0 || targetHints.length > 0 || identifiers.length >= 3 ? 'concrete' : 'abstract';
  return { title, slug, ...(feature ? { feature } : {}), allowedFiles, allowedGlobs, forbiddenPaths, forbiddenGlobs, targetHints, identifiers, testHints, keywords, specificity };
}

/** Finds non-fenced prohibition guardrail lines that lack any concrete extracted file path/glob. */
export function findUnparsedForbiddenLines(markdown: string): UnparsedForbiddenLine[] {
  const results: UnparsedForbiddenLine[] = [];
  let activeFence: { char: '`' | '~'; len: number } | null = null;
  const rawLines = markdown.split(/\r?\n/);

  for (let i = 0; i < rawLines.length; i += 1) {
    const rawLine = rawLines[i]!;
    if (activeFence) {
      const closeMatch = /^[ \t]{0,3}(`{3,}|~{3,})[ \t]*$/.exec(rawLine);
      if (closeMatch && closeMatch[1]![0] === activeFence.char && closeMatch[1]!.length >= activeFence.len) {
        activeFence = null;
      }
      continue;
    }
    const openMatch = /^[ \t]{0,3}(`{3,}|~{3,})(.*)$/.exec(rawLine);
    if (openMatch) {
      const marker = openMatch[1]!;
      const rest = openMatch[2] ?? '';
      if (marker[0] !== '`' || !rest.includes('`')) {
        activeFence = { char: marker[0] as '`' | '~', len: marker.length };
        continue;
      }
    }

    const trimmed = rawLine.trim();
    if (!trimmed || /^#{1,6}\s+/.test(trimmed) || STANDALONE_BOLD_LABEL_RE.test(trimmed)) continue;

    const stripped = trimmed
      .replace(/``(?:[^`\r\n]|`(?!`))+``|`[^`\r\n]+`/g, ' ')
      .replace(/\*\*|__/g, '');
    const hasExplicitVerb = UNPARSED_FORBIDDEN_VERB_RE.test(stripped);
    const hasKeepLeave = PATHLESS_KEEP_LEAVE_RE.test(stripped);
    if (!hasExplicitVerb && !hasKeepLeave) continue;
    if (CONTENT_OR_ADDITION_ONLY_RE.test(stripped) && !hasExplicitVerb) continue;

    const [beforeEx] = trimmed.split(EXCEPTION_SPLIT_RE, 2);
    if (extractPathTokens(beforeEx ?? trimmed).length === 0) {
      results.push({ line: i + 1, text: trimmed });
    }
  }
  return results;
}
