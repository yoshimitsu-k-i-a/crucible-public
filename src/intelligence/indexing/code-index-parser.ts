import * as path from 'node:path';

export type SourceLanguage = 'typescript' | 'javascript' | 'csharp' | 'glsl' | 'python';
export type SymbolKind = 'class' | 'struct' | 'record' | 'interface' | 'type' | 'enum' | 'function' | 'method' | 'property' | 'uniform';

export interface ParsedSymbol {
  name: string; qualifiedName: string; kind: SymbolKind; signature: string;
  startLine: number; endLine: number; parentName?: string;
}
export interface ParsedFileStructure {
  language: SourceLanguage; headerEndLine: number; lineCount: number; symbols: ParsedSymbol[];
}

const EXT_TO_LANG: Record<string, SourceLanguage> = {
  '.ts': 'typescript', '.tsx': 'typescript', '.js': 'javascript', '.mjs': 'javascript',
  '.cjs': 'javascript', '.jsx': 'javascript', '.cs': 'csharp', '.gdshader': 'glsl',
  '.gdshaderinc': 'glsl', '.py': 'python',
};
const CONTROL_WORDS = new Set([
  'if', 'else', 'for', 'foreach', 'while', 'switch', 'case', 'catch', 'finally', 'try',
  'return', 'throw', 'new', 'typeof', 'delete', 'await', 'yield', 'do', 'using', 'lock',
  'fixed', 'sizeof', 'checked', 'unchecked', 'nameof', 'default',
]);
const REF_STOPWORDS = new Set([
  'abstract', 'async', 'await', 'base', 'bool', 'boolean', 'break', 'byte', 'case', 'catch',
  'char', 'class', 'const', 'continue', 'default', 'delegate', 'delete', 'double', 'elif',
  'else', 'enum', 'event', 'except', 'export', 'extends', 'extern', 'false', 'final', 'finally',
  'float', 'foreach', 'from', 'func', 'function', 'global', 'goto', 'implements', 'import',
  'inout', 'instanceof', 'interface', 'internal', 'into', 'lambda', 'long', 'mat2', 'mat3',
  'mat4', 'namespace', 'never', 'none', 'null', 'number', 'object', 'operator', 'override',
  'package', 'params', 'partial', 'pass', 'private', 'promise', 'protected', 'public', 'raise',
  'readonly', 'record', 'require', 'return', 'sealed', 'self', 'short', 'sizeof', 'static',
  'string', 'struct', 'super', 'switch', 'this', 'throw', 'throws', 'true', 'typeof', 'uint',
  'undefined', 'uniform', 'unknown', 'unsafe', 'using', 'value', 'varying', 'vec2', 'vec3',
  'vec4', 'virtual', 'void', 'volatile', 'while', 'with', 'yield', 'console', 'math', 'json', 'array',
]);

export const splitSourceLines = (content: string): string[] =>
  (content.length === 0 ? [] : content.replace(/\r?\n$/, '').split(/\r?\n/));

export const detectLanguage = (filePath: string): SourceLanguage | null =>
  EXT_TO_LANG[path.extname(filePath).toLowerCase()] ?? null;

export const isSupportedSourceFile = (filePath: string): boolean => detectLanguage(filePath) !== null;

export function extractRefTokens(content: string, limit = 500): string[] {
  if (limit <= 0 || !content) return [];
  const out: string[] = [], seen = new Set<string>(), re = /\b[A-Za-z_][A-Za-z0-9_]{3,}\b/g;
  for (let m = re.exec(content); m !== null; m = re.exec(content)) {
    const tok = m[0];
    if (REF_STOPWORDS.has(tok.toLowerCase()) || seen.has(tok)) continue;
    seen.add(tok); out.push(tok);
    if (out.length >= limit) break;
  }
  return out;
}

const truncateSig = (raw: string): string => {
  const clean = raw.replace(/\s+/g, ' ').trim();
  return clean.length <= 140 ? clean : `${clean.slice(0, 137)}...`;
};
const makeSig = (rawLines: string[], i: number): string => truncateSig((rawLines[i] ?? '').replace(/\{\s*$/, '').trim());
const isCommentRaw = (s: string): boolean => s.startsWith('//') || s.startsWith('/*') || s.startsWith('*');

function stripCommentsAndStrings(lines: string[], allowTemplate: boolean, maskTestRegex = false): string[] {
  const regexLiteral = /\/(?:\\.|[^\n\\/[]|\[(?:\\.|[^\n\\\]])*\])+\//y;
  const text = lines.join('\n'), tmplBraceStack: number[] = [];
  let out = '', state: 'code' | 'line' | 'block' | 'sq' | 'dq' | 'verbatim' | 'tmpl' = 'code', braceDepth = 0;
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i]!, next = text[i + 1] ?? '';
    if (c === '\n') { if (state === 'line') state = 'code'; out += '\n'; continue; }
    if (state === 'line') { out += ' '; continue; }
    if (state === 'block') { if (c === '*' && next === '/') { out += '  '; i += 1; state = 'code'; } else out += ' '; continue; }
    if (state === 'sq' || state === 'dq') {
      const q = state === 'sq' ? '\'' : '"';
      if (c === '\\' && next) { out += '  '; i += 1; } else if (c === q) { out += ' '; state = 'code'; } else out += ' ';
      continue;
    }
    if (state === 'verbatim') {
      if (c === '"' && next === '"') { out += '  '; i += 1; } else if (c === '"') { out += ' '; state = 'code'; } else out += ' ';
      continue;
    }
    if (state === 'tmpl') {
      if (c === '\\' && next) { out += '  '; i += 1; }
      else if (c === '$' && next === '{') { tmplBraceStack.push(braceDepth); braceDepth += 1; out += ' {'; i += 1; state = 'code'; }
      else if (c === '`') { out += ' '; state = 'code'; } else out += ' ';
      continue;
    }
    // Regex arguments in match()/assert.match() may contain quotes and parentheses.
    if (maskTestRegex && c === '/' && next !== '/' && next !== '*') {
      let prev = i - 1;
      while (prev >= 0 && /\s/.test(text[prev]!)) prev--;
      regexLiteral.lastIndex = i;
      if (prev >= 0 && '(:,=[!'.includes(text[prev]!) && regexLiteral.test(text)) {
        out += ' '.repeat(regexLiteral.lastIndex - i);
        i = regexLiteral.lastIndex - 1;
        continue;
      }
    }
    if (c === '/' && next === '/') { out += '  '; i += 1; state = 'line'; }
    else if (c === '/' && next === '*') { out += '  '; i += 1; state = 'block'; }
    else if (!allowTemplate && c === '@' && next === '"') { out += '  '; i += 1; state = 'verbatim'; }
    else if (c === '\'') { out += ' '; state = 'sq'; }
    else if (c === '"') { out += ' '; state = 'dq'; }
    else if (allowTemplate && c === '`') { out += ' '; state = 'tmpl'; }
    else {
      if (c === '{') braceDepth += 1;
      else if (c === '}') {
        braceDepth = Math.max(0, braceDepth - 1);
        if (allowTemplate && tmplBraceStack.length > 0 && tmplBraceStack[tmplBraceStack.length - 1] === braceDepth) {
          tmplBraceStack.pop(); state = 'tmpl';
        }
      }
      out += c;
    }
  }
  return out.split('\n');
}

/** One-based end of a standalone JS/TS test call, or undefined on uncertain boundaries. */
export function testCallEnd(content: string, startLine: number): number | undefined {
  const lines = stripCommentsAndStrings(splitSourceLines(content), true, true);
  if (!/^\s*(?:it|test)\s*\(/.test(lines[startLine - 1] ?? '')) return;
  let depth = 0;
  for (let i = startLine - 1; i < lines.length; i++) {
    const line = lines[i]!;
    for (let j = 0; j < line.length; j++) {
      if (line[j] === '(') depth++;
      if (line[j] === ')' && --depth === 0) {
        return /^\s*;?\s*$/.test(line.slice(j + 1)) ? i + 1 : undefined;
      }
    }
  }
  return;
}

function countBraceDelta(line: string): { open: number; close: number } {
  let open = 0, close = 0;
  for (let i = 0; i < line.length; i += 1) { if (line[i] === '{') open += 1; else if (line[i] === '}') close += 1; }
  return { open, close };
}

function findBlockEnd(codeLines: string[], startIdx: number): number {
  let parens = 0, depth = 0, seenOpen = false;
  for (let i = startIdx; i < codeLines.length; i += 1) {
    const line = codeLines[i]!;
    for (let j = 0; j < line.length; j += 1) {
      const c = line[j]!;
      // A destructured argument or default object is not the function body.
      if (!seenOpen && c === '(') parens++;
      if (!seenOpen && c === ')' && parens) parens--;
      if (parens) continue;
      if (c === '{') { depth += 1; seenOpen = true; }
      else if (c === '}') { depth -= 1; if (seenOpen && depth <= 0) return i + 1; }
      else if (!seenOpen && depth === 0 && c === ';') return i + 1;
    }
  }
  return codeLines.length;
}

type ScopeFrame = { kind: 'ns' | 'type'; name: string; bodyDepth: number; entered: boolean };
function popScopes(stack: ScopeFrame[], depth: number, lineTrimmed?: string): void {
  while (stack.length > 0) {
    const top = stack[stack.length - 1]!;
    if (depth >= top.bodyDepth) break;
    if (!top.entered && (lineTrimmed === undefined || !lineTrimmed || lineTrimmed.startsWith('{'))) break;
    stack.pop();
  }
}

function parseTsJs(rawLines: string[]): { headerEndLine: number; symbols: ParsedSymbol[] } {
  const code = stripCommentsAndStrings(rawLines, true), classStack: ScopeFrame[] = [], symbols: ParsedSymbol[] = [];
  let headerEndLine = 0, inHeader = true, braceDepth = 0;
  for (let i = 0; i < code.length; i += 1) {
    const trimmed = code[i]!.trim(), rawTrimmed = rawLines[i]!.trim();
    if (inHeader) {
      if (!trimmed && (!rawTrimmed || isCommentRaw(rawTrimmed))) headerEndLine = i + 1;
      else if (/^(?:import\b|export\s+(?:\*|\{[^}]*\})\s+from\b)/.test(trimmed) || /^['"]use (?:strict|client|server)['"]/.test(rawTrimmed)) headerEndLine = findBlockEnd(code, i);
      else if (i + 1 > headerEndLine) inHeader = false;
    }
    const { open, close } = countBraceDelta(code[i]!), prevDepth = braceDepth;
    popScopes(classStack, prevDepth, trimmed);
    if (trimmed) {
      if (prevDepth === 0) {
        const typeM = /^(?:export\s+(?:default\s+)?)?(?:declare\s+)?(?:abstract\s+)?(class|interface|type|enum)\s+([A-Za-z_$][\w$]*)/.exec(trimmed);
        if (typeM) {
          const kind = typeM[1] as SymbolKind, name = typeM[2]!;
          symbols.push({ name, qualifiedName: name, kind, signature: makeSig(rawLines, i), startLine: i + 1, endLine: findBlockEnd(code, i) });
          if (kind === 'class' && (open > close || (open === 0 && (code[i + 1] ?? '').trim().startsWith('{')))) {
            classStack.push({ kind: 'type', name, bodyDepth: prevDepth + 1, entered: open > close });
          }
        } else {
          const fnM = /^(?:export\s+(?:default\s+)?)?(?:declare\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)\s*[<(]/.exec(trimmed);
          const arrowM = !fnM ? /^(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s+)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*(?::[^=]+)?=>/.exec(trimmed) : null;
          const name = fnM?.[1] ?? arrowM?.[1];
          if (name) symbols.push({ name, qualifiedName: name, kind: 'function', signature: makeSig(rawLines, i), startLine: i + 1, endLine: findBlockEnd(code, i) });
        }
      } else if (classStack.length > 0 && prevDepth === classStack[classStack.length - 1]!.bodyDepth) {
        const cls = classStack[classStack.length - 1]!;
        const mM = /^(?:(?:public|private|protected|static|readonly|override|abstract|async|declare|get|set)\s+)*([A-Za-z_$#][\w$]*)\s*(?:<[^>]+>)?\s*\([^;]*\)\s*(?::[^{;]+)?(?:\{|;|$)/.exec(trimmed);
        if (mM && !CONTROL_WORDS.has(mM[1]!)) {
          const name = mM[1]!;
          symbols.push({ name, qualifiedName: `${cls.name}.${name}`, kind: 'method', signature: makeSig(rawLines, i), startLine: i + 1, endLine: findBlockEnd(code, i), parentName: cls.name });
        }
      }
    }
    braceDepth = Math.max(0, braceDepth + open - close);
    for (const f of classStack) if (braceDepth >= f.bodyDepth) f.entered = true;
    while (classStack.length > 0 && classStack[classStack.length - 1]!.entered && braceDepth < classStack[classStack.length - 1]!.bodyDepth) classStack.pop();
  }
  return { headerEndLine, symbols };
}

function parseCSharp(rawLines: string[]): { headerEndLine: number; symbols: ParsedSymbol[] } {
  const code = stripCommentsAndStrings(rawLines, false), stack: ScopeFrame[] = [], symbols: ParsedSymbol[] = [];
  let headerEndLine = 0, inHeader = true, braceDepth = 0;
  const typeParent = (): string | undefined => { const n = stack.filter((s) => s.kind === 'type').map((s) => s.name); return n.length ? n.join('.') : undefined; };
  for (let i = 0; i < code.length; i += 1) {
    const trimmed = code[i]!.trim(), rawTrimmed = rawLines[i]!.trim();
    if (inHeader) {
      if (!trimmed && (!rawTrimmed || isCommentRaw(rawTrimmed))) headerEndLine = i + 1;
      else if (/^(?:global\s+)?using\b/.test(trimmed) || /^#(?:pragma|nullable|region|endregion)\b/.test(rawTrimmed) || /^namespace\s+[A-Za-z_][\w.]*\s*;/.test(trimmed)) headerEndLine = i + 1;
      else inHeader = false;
    }
    const { open, close } = countBraceDelta(code[i]!), prevDepth = braceDepth;
    popScopes(stack, prevDepth, trimmed);
    if (trimmed && !trimmed.startsWith('[')) {
      const nsM = /^namespace\s+([A-Za-z_][\w.]*)\s*\{?$/.exec(trimmed);
      if (nsM && !trimmed.endsWith(';')) {
        if (open > close || (open === 0 && (code[i + 1] ?? '').trim().startsWith('{'))) stack.push({ kind: 'ns', name: nsM[1]!, bodyDepth: prevDepth + 1, entered: open > close });
      } else {
        const typeM = /^(?:(?:public|private|protected|internal|static|abstract|sealed|partial|readonly|new|unsafe|file)\s+)*(class|struct|record(?:\s+(?:struct|class))?|interface|enum)\s+([A-Za-z_]\w*)/.exec(trimmed);
        if (typeM) {
          const kind = typeM[1]!.split(/\s+/)[0] as SymbolKind, name = typeM[2]!, parentName = typeParent();
          symbols.push({ name, qualifiedName: parentName ? `${parentName}.${name}` : name, kind, signature: makeSig(rawLines, i), startLine: i + 1, endLine: findBlockEnd(code, i), ...(parentName ? { parentName } : {}) });
          if (open > close || (open === 0 && (code[i + 1] ?? '').trim().startsWith('{'))) stack.push({ kind: 'type', name, bodyDepth: prevDepth + 1, entered: open > close });
        } else if (stack.length > 0 && stack[stack.length - 1]!.kind === 'type' && prevDepth === stack[stack.length - 1]!.bodyDepth) {
          const parentName = typeParent()!, firstWord = trimmed.split(/[\s(<]/)[0] ?? '';
          const methM = /^(?:(?:public|private|protected|internal|static|virtual|override|abstract|sealed|async|extern|unsafe|new|partial)\s+)*(?:[\w<>\[\]?.,]+\s+)?([A-Za-z_]\w*)\s*(?:<[^>]+>)?\s*\([^;]*\)\s*(?:where\s+[^{;]+)?(?:\{|=>|;|$)/.exec(trimmed);
          const propM = !methM ? /^(?:(?:public|private|protected|internal|static|virtual|override|abstract|sealed|new|required)\s+)*[\w<>\[\]?.,]+\s+([A-Za-z_]\w*)\s*(?:=>|\{\s*(?:get|set|init)\b)/.exec(trimmed) : null;
          if (methM && !CONTROL_WORDS.has(methM[1]!) && !CONTROL_WORDS.has(firstWord)) {
            symbols.push({ name: methM[1]!, qualifiedName: `${parentName}.${methM[1]!}`, kind: 'method', signature: makeSig(rawLines, i), startLine: i + 1, endLine: findBlockEnd(code, i), parentName });
          } else if (propM && !CONTROL_WORDS.has(propM[1]!)) {
            symbols.push({ name: propM[1]!, qualifiedName: `${parentName}.${propM[1]!}`, kind: 'property', signature: makeSig(rawLines, i), startLine: i + 1, endLine: findBlockEnd(code, i), parentName });
          }
        }
      }
    }
    braceDepth = Math.max(0, braceDepth + open - close);
    for (const f of stack) if (braceDepth >= f.bodyDepth) f.entered = true;
    while (stack.length > 0 && stack[stack.length - 1]!.entered && braceDepth < stack[stack.length - 1]!.bodyDepth) stack.pop();
  }
  return { headerEndLine, symbols };
}

function parseGlsl(rawLines: string[]): { headerEndLine: number; symbols: ParsedSymbol[] } {
  const code = stripCommentsAndStrings(rawLines, false), symbols: ParsedSymbol[] = [];
  let headerEndLine = 0, inHeader = true, braceDepth = 0;
  for (let i = 0; i < code.length; i += 1) {
    const trimmed = code[i]!.trim(), rawTrimmed = rawLines[i]!.trim();
    if (inHeader) {
      if (!trimmed && (!rawTrimmed || isCommentRaw(rawTrimmed))) headerEndLine = i + 1;
      else if (/^(?:shader_type|render_mode|group_uniforms|precision)\b/.test(trimmed) || /^#(?:include|define|if|ifdef|ifndef|elif|else|endif|pragma)\b/.test(rawTrimmed)) headerEndLine = i + 1;
      else inHeader = false;
    }
    const { open, close } = countBraceDelta(code[i]!);
    if (braceDepth === 0 && trimmed) {
      const uniM = /^(?:group_uniforms[^;]*;\s*)?(?:global\s+)?uniform\s+[\w]+\s+([A-Za-z_]\w*)/.exec(trimmed);
      const structM = !uniM ? /^struct\s+([A-Za-z_]\w*)/.exec(trimmed) : null;
      const fnM = !uniM && !structM ? /^[A-Za-z_]\w*\s+([A-Za-z_]\w*)\s*\([^;]*\)\s*(?:\{|$)/.exec(trimmed) : null;
      const hit = uniM ? ['uniform', uniM[1]!] : structM ? ['struct', structM[1]!] : fnM && !CONTROL_WORDS.has(fnM[1]!) && !/^(?:uniform|struct|varying|const)\b/.test(trimmed) ? ['function', fnM[1]!] : null;
      if (hit) symbols.push({ name: hit[1]!, qualifiedName: hit[1]!, kind: hit[0] as SymbolKind, signature: makeSig(rawLines, i), startLine: i + 1, endLine: findBlockEnd(code, i) });
    }
    braceDepth = Math.max(0, braceDepth + open - close);
  }
  return { headerEndLine, symbols };
}

function findPyBlockEnd(lines: string[], startIdx: number, baseIndent: number): number {
  let last = startIdx + 1;
  for (let i = startIdx + 1; i < lines.length; i += 1) {
    const raw = lines[i]!, trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    if (raw.length - raw.trimStart().length <= baseIndent) break;
    last = i + 1;
  }
  return last;
}

function parsePython(rawLines: string[]): { headerEndLine: number; symbols: ParsedSymbol[] } {
  let headerEndLine = 0, inHeader = true, headerParenDepth = 0, tripleQuote: '"""' | '\'\'\'' | null = null;
  const classStack: Array<{ name: string; indent: number }> = [], symbols: ParsedSymbol[] = [];
  const updateParen = (s: string) => { for (const ch of s) { if (ch === '(') headerParenDepth += 1; else if (ch === ')') headerParenDepth = Math.max(0, headerParenDepth - 1); } };

  for (let i = 0; i < rawLines.length; i += 1) {
    const raw = rawLines[i]!, trimmed = raw.trim();
    if (tripleQuote) { if (trimmed.includes(tripleQuote)) { tripleQuote = null; if (inHeader) headerEndLine = i + 1; } continue; }
    if (trimmed.startsWith('"""') || trimmed.startsWith('\'\'\'')) {
      const q = trimmed.startsWith('"""') ? '"""' : '\'\'\'';
      if (inHeader) headerEndLine = i + 1;
      if (trimmed.indexOf(q, 3) === -1) tripleQuote = q;
      continue;
    }
    if (inHeader) {
      if (headerParenDepth > 0 || !trimmed || trimmed.startsWith('#') || /^(?:import|from)\b/.test(trimmed)) {
        headerEndLine = i + 1; if (headerParenDepth > 0 || /^(?:import|from)\b/.test(trimmed)) updateParen(trimmed); continue;
      }
      inHeader = false;
    }
    if (!trimmed || trimmed.startsWith('#')) continue;
    const indent = raw.length - raw.trimStart().length;
    while (classStack.length > 0 && indent <= classStack[classStack.length - 1]!.indent) classStack.pop();
    const clsM = /^class\s+([A-Za-z_]\w*)\b/.exec(trimmed), defM = !clsM ? /^(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/.exec(trimmed) : null;
    if (clsM || defM) {
      const name = (clsM ?? defM)![1]!, parentName = classStack.length > 0 ? classStack.map((c) => c.name).join('.') : undefined;
      const kind: SymbolKind = clsM ? 'class' : (parentName ? 'method' : 'function');
      symbols.push({
        name, qualifiedName: parentName ? `${parentName}.${name}` : name, kind,
        signature: truncateSig(trimmed.replace(/:\s*$/, '')), startLine: i + 1, endLine: findPyBlockEnd(rawLines, i, indent),
        ...(parentName ? { parentName } : {}),
      });
      if (clsM) classStack.push({ name, indent });
    }
  }
  return { headerEndLine, symbols };
}

export function parseSourceStructure(filePath: string, content: string): ParsedFileStructure {
  const language = detectLanguage(filePath);
  if (!language) throw new Error(`Unsupported source file extension: ${filePath}`);
  const lines = splitSourceLines(content);
  const parsed = language === 'typescript' || language === 'javascript' ? parseTsJs(lines)
    : language === 'csharp' ? parseCSharp(lines) : language === 'glsl' ? parseGlsl(lines) : parsePython(lines);
  return { language, headerEndLine: parsed.headerEndLine, lineCount: lines.length, symbols: parsed.symbols };
}
