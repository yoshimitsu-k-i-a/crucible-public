export type FileLinkKind = 'code' | 'image' | 'video' | 'file';

export interface ResolvedFileLinkInfo {
  target: string;
  kind?: FileLinkKind | undefined;
}

export interface ResolvedImagePreview {
  src: string;
  fileTarget: string;
  alt?: string | undefined;
}

export interface MarkdownRenderOptions {
  resolveCodeLink?: ((rawCode: string) => ResolvedFileLinkInfo | string | null | undefined) | undefined;
  classifyFileLink?: ((href: string) => FileLinkKind | undefined) | undefined;
  resolveImage?: ((href: string, alt: string) => ResolvedImagePreview | null | undefined) | undefined;
  renderMermaid?: ((source: string) => { svg: string; kind?: string | undefined } | null | undefined) | undefined;
}

const HTML_SLOT_RE = /\u0000S(\d+)\u0000/g;
const CODE_SLOT_RE = /\u0000C(\d+)\u0000/g;
const HTML_BR_RE = /<br\s*\/?>/gi;
const TABLE_SEP_RE = /^\s*\|?(?:\s*:?-+:?\s*\|)+(?:\s*:?-+:?\s*)?$/;
const FENCE_OPEN_RE = /^\s*(`{3,})([a-zA-Z0-9_+-]*)\s*$/;
const HEADING_RE = /^(#{1,4})\s+(.*)$/;
const HR_RE = /^(?:---|\*\*\*|___)\s*$/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const DISALLOWED_SCHEME_RE = /^(?:javascript|vbscript|data|blob|about|command|vscode|vscode-insiders|mailto|tel|http|https|file|ftp|ssh|ws|wss|sms|sip|urn):/i;
const ROOT_LINE_ANCHOR_RE = /^[^:/\\?#\x00-\x1f]+:\d+(?::\d+|-\d+)?$/;
const BARE_URL_RE = /(?:https?:\/\/|file:\/\/)[^\s<>\u0000]+/gi;
const TRAILING_URL_PUNCT_RE = /[.,;:!?'"。、」』）］】》〉]$/;
const BARE_SCHEME_ONLY_RE = /^(?:https?:\/\/|file:\/\/\/?)$/i;
const SAFE_IMAGE_PREVIEW_SRC_RE = /^(?:https:\/\/|vscode-webview:\/\/|vscode-resource:|vscode-webview-resource:)/i;

export function escapeHtml(str: string): string {
  return str.replace(/[&<>"']/g, (ch) =>
    ch === '&' ? '&amp;' : ch === '<' ? '&lt;' : ch === '>' ? '&gt;' : ch === '"' ? '&quot;' : '&#39;',
  );
}

function formatStyled(raw: string): string {
  return escapeHtml(raw)
    .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
    .replace(/~~([^~\n]+)~~/g, '<del>$1</del>')
    .replace(/(^|[^*])\*(?!\s)([^*\n]*?\S)\*(?!\*)/g, '$1<em>$2</em>');
}

function formatLabelHtml(label: string, codeSpans: readonly string[]): string {
  return formatStyled(label).replace(
    CODE_SLOT_RE,
    (_, idx: string) => `<code>${escapeHtml(codeSpans[Number(idx)] ?? '')}</code>`,
  );
}

function restoreCodeSlots(text: string, codeSpans: readonly string[]): string {
  return text.replace(CODE_SLOT_RE, (_, idx: string) => `\`${codeSpans[Number(idx)] ?? ''}\``);
}

function restoreCodeSlotsPlain(text: string, codeSpans: readonly string[]): string {
  return text.replace(CODE_SLOT_RE, (_, idx: string) => codeSpans[Number(idx)] ?? '');
}

function renderImagePreviewCard(
  preview: ResolvedImagePreview,
  display: string,
  altPlain: string,
  codeSpans: readonly string[],
): string | null {
  const src = preview.src.trim();
  const fileTarget = preview.fileTarget.trim();
  if (!src || CONTROL_CHAR_RE.test(src) || !SAFE_IMAGE_PREVIEW_SRC_RE.test(src)) return null;
  if (!fileTarget || CONTROL_CHAR_RE.test(fileTarget)) return null;
  const labelPlain = restoreCodeSlotsPlain(display, codeSpans).trim() || deriveImageLabel(fileTarget);
  const altText = preview.alt !== undefined ? preview.alt : altPlain;
  const captionHtml = formatLabelHtml(display, codeSpans);
  const safeSrc = escapeHtml(src);
  const safeTarget = escapeHtml(fileTarget);
  const safeLabel = escapeHtml(labelPlain);
  const safeAlt = escapeHtml(altText);
  return `<span class="md-img-card"><button type="button" class="md-img-btn" data-preview-kind="image" data-preview-src="${safeSrc}" data-file="${safeTarget}" data-preview-label="${safeLabel}" aria-label="Enlarge image: ${safeLabel}"><img class="md-img-thumb" src="${safeSrc}" alt="${safeAlt}" loading="lazy" decoding="async" /></button><span class="md-img-caption"><a href="#" class="file-link" data-file="${safeTarget}" data-kind="image">${captionHtml}</a></span></span>`;
}

function renderFileAnchor(labelHtml: string, href: string, options?: MarkdownRenderOptions): string {
  const kind = options?.classifyFileLink?.(href);
  const kindAttr = kind ? ` data-kind="${escapeHtml(kind)}"` : '';
  return `<a href="#" class="file-link" data-file="${escapeHtml(href)}"${kindAttr}>${labelHtml}</a>`;
}

function renderLink(
  label: string,
  rawHref: string,
  options: MarkdownRenderOptions | undefined,
  codeSpans: readonly string[],
): string {
  const labelHtml = formatLabelHtml(label, codeSpans);
  const href = rawHref.trim();
  if (!href || CONTROL_CHAR_RE.test(href)) return labelHtml;
  if (/^https?:\/\//i.test(href)) {
    return `<a href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">${labelHtml}</a>`;
  }
  if (/^file:\/\//i.test(href) || /^[a-z]:[\\/]/i.test(href)) {
    return renderFileAnchor(labelHtml, href, options);
  }
  const compact = href.replace(/\s+/g, '');
  if (DISALLOWED_SCHEME_RE.test(compact)) return labelHtml;
  const beforeSep = compact.split(/[/\\?#]/, 1)[0] ?? '';
  if (!beforeSep.includes(':') || ROOT_LINE_ANCHOR_RE.test(href)) {
    return renderFileAnchor(labelHtml, href, options);
  }
  return labelHtml;
}

function deriveImageLabel(href: string): string {
  const stripped = href.split(/[?#]/, 1)[0] ?? '';
  const base = stripped.split(/[\\/]/).pop();
  return base || href;
}

function stripOptionalLinkTitle(inner: string): string {
  const trimmed = inner.trim();
  if (trimmed.length < 3) return trimmed;
  const quote = trimmed[trimmed.length - 1];
  if (quote !== '"' && quote !== "'") return trimmed;
  for (let k = trimmed.length - 2; k >= 1; k -= 1) {
    if (trimmed[k] !== quote) continue;
    let backslashes = 0;
    let b = k - 1;
    while (b >= 0 && trimmed[b] === '\\') {
      backslashes += 1;
      b -= 1;
    }
    if (backslashes % 2 === 0) {
      const prev = trimmed[k - 1];
      if (prev === ' ' || prev === '\t') {
        const dest = trimmed.slice(0, k).trimEnd();
        if (dest.length > 0) return dest;
      }
      break;
    }
  }
  return trimmed;
}

function buildDelimMatches(input: string): { matchBracket: Map<number, number>; matchParen: Map<number, number> } {
  const matchBracket = new Map<number, number>();
  const matchParen = new Map<number, number>();
  const bracketStack: number[] = [];
  const parenStack: number[] = [];
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!;
    if (ch === '[') bracketStack.push(i);
    else if (ch === ']' && bracketStack.length > 0) matchBracket.set(bracketStack.pop()!, i);
    else if (ch === '(') parenStack.push(i);
    else if (ch === ')' && parenStack.length > 0) matchParen.set(parenStack.pop()!, i);
  }
  return { matchBracket, matchParen };
}

function replaceMarkdownLinks(
  work: string,
  codeSpans: readonly string[],
  pushHtmlSlot: (html: string) => string,
  options?: MarkdownRenderOptions,
): string {
  const { matchBracket, matchParen } = buildDelimMatches(work);
  let out = '';
  let i = 0;
  let noGtAfter = Number.POSITIVE_INFINITY;

  while (i < work.length) {
    const isBang = work[i] === '!' && work[i + 1] === '[';
    const isOpen = isBang || work[i] === '[';
    if (!isOpen) {
      out += work[i]!;
      i += 1;
      continue;
    }
    const openBracket = isBang ? i + 1 : i;
    const closeBracket = matchBracket.get(openBracket);
    if (closeBracket === undefined || work[closeBracket + 1] !== '(') {
      out += work[i]!;
      i += 1;
      continue;
    }
    const label = work.slice(openBracket + 1, closeBracket);
    if (!isBang && !label) {
      out += work[i]!;
      i += 1;
      continue;
    }

    const destOpen = closeBracket + 1;
    let p = destOpen + 1;
    while (p < work.length && (work[p] === ' ' || work[p] === '\t')) p += 1;

    let href: string | null = null;
    let endIdx = -1;

    if (work[p] === '<') {
      if (p < noGtAfter) {
        const gt = work.indexOf('>', p + 1);
        if (gt === -1) {
          noGtAfter = Math.min(noGtAfter, p);
        } else {
          const rawDest = work.slice(p + 1, gt);
          let q = gt + 1;
          while (q < work.length && (work[q] === ' ' || work[q] === '\t')) q += 1;
          if (work[q] === ')') {
            href = rawDest;
            endIdx = q + 1;
          } else if (q > gt + 1 && (work[q] === '"' || work[q] === "'")) {
            const quote = work[q]!;
            let k = q + 1;
            while (k < work.length && work[k] !== quote) {
              if (work[k] === '\\' && k + 1 < work.length) k += 2;
              else k += 1;
            }
            if (k < work.length && work[k] === quote) {
              let afterTitle = k + 1;
              while (afterTitle < work.length && (work[afterTitle] === ' ' || work[afterTitle] === '\t')) afterTitle += 1;
              if (work[afterTitle] === ')') {
                href = rawDest;
                endIdx = afterTitle + 1;
              }
            }
          }
        }
      }
    } else {
      const closeParen = matchParen.get(destOpen);
      if (closeParen !== undefined) {
        const inner = work.slice(destOpen + 1, closeParen).trim();
        href = stripOptionalLinkTitle(inner).trim();
        endIdx = closeParen + 1;
      }
    }

    if (href === null || !href.trim()) {
      out += work[i]!;
      i += 1;
      continue;
    }

    const cleanHref = restoreCodeSlots(href, codeSpans);
    const trimmedHref = cleanHref.trim();
    const display = isBang && !label.trim() ? deriveImageLabel(cleanHref) : label;
    let rendered = '';
    if (isBang && options?.resolveImage && trimmedHref && !CONTROL_CHAR_RE.test(trimmedHref) && !/^https?:\/\//i.test(trimmedHref)) {
      const altPlain = restoreCodeSlotsPlain(label, codeSpans);
      const preview = options.resolveImage(trimmedHref, altPlain);
      if (preview) {
        rendered = renderImagePreviewCard(preview, display, altPlain, codeSpans) ?? '';
      }
    }
    out += pushHtmlSlot(rendered || renderLink(display, cleanHref, options, codeSpans));
    i = endIdx;
  }

  return out;
}

function countChar(str: string, target: string): number {
  let count = 0;
  for (let i = 0; i < str.length; i += 1) {
    if (str[i] === target) count += 1;
  }
  return count;
}

function splitTrailingUrlPunctuation(rawUrl: string): { url: string; trailing: string } {
  let url = rawUrl;
  while (url.length > 0) {
    const last = url[url.length - 1]!;
    if (TRAILING_URL_PUNCT_RE.test(last)) {
      url = url.slice(0, -1);
      continue;
    }
    const pairOpen = last === ')' ? '(' : last === ']' ? '[' : last === '}' ? '{' : '';
    if (pairOpen && countChar(url, last) > countChar(url, pairOpen)) {
      url = url.slice(0, -1);
      continue;
    }
    break;
  }
  return { url, trailing: rawUrl.slice(url.length) };
}

function renderInline(raw: string, options?: MarkdownRenderOptions): string {
  const htmlSlots: string[] = [];
  const codeSpans: string[] = [];
  const pushHtmlSlot = (html: string): string => {
    htmlSlots.push(html);
    return `\u0000S${htmlSlots.length - 1}\u0000`;
  };
  let work = raw.replace(/`([^`\n]+)`/g, (_, code: string) => {
    codeSpans.push(code);
    return `\u0000C${codeSpans.length - 1}\u0000`;
  });

  work = replaceMarkdownLinks(work, codeSpans, pushHtmlSlot, options);

  work = work.replace(BARE_URL_RE, (fullUrl) => {
    const { url, trailing } = splitTrailingUrlPunctuation(fullUrl);
    if (!url || BARE_SCHEME_ONLY_RE.test(url)) return fullUrl;
    return `${pushHtmlSlot(renderLink(url, url, options, codeSpans))}${trailing}`;
  });

  if (options?.resolveCodeLink) {
    work = work.replace(CODE_SLOT_RE, (full, idxStr: string) => {
      const code = codeSpans[Number(idxStr)] ?? '';
      const resolved = options.resolveCodeLink!(code);
      if (!resolved) return full;
      const target = typeof resolved === 'string' ? resolved : resolved.target;
      if (!target) return full;
      const kind = (typeof resolved === 'string' ? undefined : resolved.kind) ?? options.classifyFileLink?.(target);
      const kindAttr = kind ? ` data-kind="${escapeHtml(kind)}"` : '';
      return pushHtmlSlot(
        `<a href="#" class="file-link file-link-code" data-file="${escapeHtml(target)}"${kindAttr}><code>${escapeHtml(code)}</code></a>`,
      );
    });
  }

  work = work.replace(HTML_BR_RE, () => pushHtmlSlot('<br>'));

  let html = formatStyled(work);
  for (let depth = 0; depth < 8; depth += 1) {
    if (!html.includes('\u0000')) break;
    const next = html
      .replace(HTML_SLOT_RE, (_, idx: string) => htmlSlots[Number(idx)] ?? '')
      .replace(CODE_SLOT_RE, (_, idx: string) => `<code>${escapeHtml(codeSpans[Number(idx)] ?? '')}</code>`);
    if (next === html) break;
    html = next;
  }
  return html;
}

function splitTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  return trimmed.split('|').map((c) => c.trim());
}

interface ListMarker {
  kind: 'ul' | 'ol';
  start: number;
  markerIndent: number;
  contentIndent: number;
  text: string;
}

function measureIndent(line: string): { indent: number; rest: string } {
  let indent = 0;
  let i = 0;
  while (i < line.length) {
    const ch = line[i]!;
    if (ch === ' ') {
      indent += 1;
      i += 1;
    } else if (ch === '\t') {
      indent += 4 - (indent % 4);
      i += 1;
    } else {
      break;
    }
  }
  return { indent, rest: line.slice(i) };
}

function measureSpaceWidth(ws: string, startCol: number): number {
  let col = startCol;
  for (let i = 0; i < ws.length; i += 1) {
    if (ws[i] === '\t') col += 4 - (col % 4);
    else col += 1;
  }
  return col - startCol;
}

function stripIndent(line: string, cols: number): string {
  if (cols <= 0) return line;
  let col = 0;
  let i = 0;
  while (i < line.length && col < cols) {
    const ch = line[i]!;
    if (ch === ' ') {
      col += 1;
      i += 1;
    } else if (ch === '\t') {
      const nextCol = col + (4 - (col % 4));
      if (nextCol <= cols) {
        col = nextCol;
        i += 1;
      } else {
        return `${' '.repeat(nextCol - cols)}${line.slice(i + 1)}`;
      }
    } else {
      break;
    }
  }
  return line.slice(i);
}

function parseListMarker(line: string): ListMarker | null {
  const { indent, rest } = measureIndent(line);
  if (indent < 4 && HR_RE.test(rest)) return null;
  const ul = /^([-*+])([ \t]+)(.*)$/.exec(rest);
  if (ul) {
    const wsCols = measureSpaceWidth(ul[2]!, indent + 1);
    return { kind: 'ul', start: 1, markerIndent: indent, contentIndent: indent + 1 + wsCols, text: ul[3]! };
  }
  const ol = /^(\d{1,9})\.([ \t]+)(.*)$/.exec(rest);
  if (ol) {
    const digits = ol[1]!;
    const wsCols = measureSpaceWidth(ol[2]!, indent + digits.length + 1);
    return {
      kind: 'ol',
      start: Number.parseInt(digits, 10),
      markerIndent: indent,
      contentIndent: indent + digits.length + 1 + wsCols,
      text: ol[3]!,
    };
  }
  return null;
}

function isBlockStarter(lines: string[], idx: number): boolean {
  const line = lines[idx] ?? '';
  const next = lines[idx + 1] ?? '';
  return (
    !line.trim() ||
    FENCE_OPEN_RE.test(line) ||
    HEADING_RE.test(line) ||
    HR_RE.test(line) ||
    /^>\s?/.test(line) ||
    parseListMarker(line) !== null ||
    (line.includes('|') && idx + 1 < lines.length && TABLE_SEP_RE.test(next))
  );
}

function isNonParagraphStarter(lines: string[], idx: number): boolean {
  const line = lines[idx] ?? '';
  const next = lines[idx + 1] ?? '';
  return (
    !line.trim() ||
    FENCE_OPEN_RE.test(line) ||
    HEADING_RE.test(line) ||
    HR_RE.test(line) ||
    /^>\s?/.test(line) ||
    parseListMarker(line) !== null ||
    (line.includes('|') && idx + 1 < lines.length && TABLE_SEP_RE.test(next))
  );
}

interface ItemContLine {
  raw: string;
  indent: number;
  blank: boolean;
  lazy: boolean;
}

interface ListItemData {
  firstText: string;
  contLines: ItemContLine[];
  contentIndent: number;
  minChildIndent: number;
  hasInternalBlank: boolean;
}

function parseList(lines: string[], startIdx: number, options?: MarkdownRenderOptions): { html: string; nextIdx: number } {
  const first = parseListMarker(lines[startIdx]!)!;
  const listKind = first.kind;
  const listStart = first.start;
  const items: ListItemData[] = [];
  let hasBlankBetweenItems = false;
  let i = startIdx;

  while (i < lines.length) {
    const curMarker = parseListMarker(lines[i]!);
    if (!curMarker || curMarker.kind !== listKind) break;

    const minChildIndent = Math.min(curMarker.contentIndent, curMarker.markerIndent + 2);
    const contLines: ItemContLine[] = [];
    let hasInternalBlank = false;
    const firstFence = FENCE_OPEN_RE.exec(curMarker.text);
    let openFenceLen = firstFence ? firstFence[1]!.length : 0;
    let inParagraph = !firstFence && curMarker.text.trim().length > 0 && !isNonParagraphStarter([curMarker.text], 0);
    i += 1;

    while (i < lines.length) {
      const line = lines[i]!;
      const { indent } = measureIndent(line);

      if (openFenceLen > 0) {
        contLines.push({ raw: line, indent, blank: !line.trim(), lazy: false });
        if (new RegExp(`^\\s*\`{${openFenceLen},}\\s*$`).test(line)) {
          openFenceLen = 0;
        }
        i += 1;
        continue;
      }

      if (!line.trim()) {
        let peekIdx = i + 1;
        while (peekIdx < lines.length && !lines[peekIdx]!.trim()) peekIdx += 1;
        if (peekIdx >= lines.length) {
          i = peekIdx;
          break;
        }
        const peekLine = lines[peekIdx]!;
        const peekIndent = measureIndent(peekLine).indent;
        if (peekIndent >= minChildIndent) {
          for (let b = i; b < peekIdx; b += 1) {
            contLines.push({ raw: '', indent: 0, blank: true, lazy: false });
          }
          hasInternalBlank = true;
          inParagraph = false;
          i = peekIdx;
          continue;
        }
        const peekMarker = parseListMarker(peekLine);
        if (peekMarker && peekMarker.kind === listKind && peekMarker.markerIndent < minChildIndent) {
          hasBlankBetweenItems = true;
        }
        i = peekIdx;
        break;
      }

      const nextMarker = parseListMarker(line);
      if (nextMarker) {
        if (nextMarker.markerIndent >= minChildIndent) {
          contLines.push({ raw: line, indent, blank: false, lazy: false });
          inParagraph = false;
          i += 1;
          continue;
        }
        break;
      }

      if (indent >= minChildIndent) {
        const stripped = stripIndent(line, minChildIndent);
        const fenceOpen = FENCE_OPEN_RE.exec(stripped);
        if (fenceOpen) {
          openFenceLen = fenceOpen[1]!.length;
          inParagraph = false;
        } else {
          inParagraph = !isNonParagraphStarter([stripped, lines[i + 1] ?? ''], 0);
        }
        contLines.push({ raw: line, indent, blank: false, lazy: false });
        i += 1;
        continue;
      }

      if (inParagraph && !isBlockStarter(lines, i)) {
        contLines.push({ raw: line, indent, blank: false, lazy: true });
        i += 1;
        continue;
      }

      break;
    }

    items.push({
      firstText: curMarker.text,
      contLines,
      contentIndent: curMarker.contentIndent,
      minChildIndent,
      hasInternalBlank,
    });

    if (i < lines.length) {
      const nextSibling = parseListMarker(lines[i]!);
      if (!nextSibling || nextSibling.kind !== listKind || nextSibling.markerIndent >= minChildIndent) {
        break;
      }
    }
  }

  const loose = hasBlankBetweenItems || items.some((it) => it.hasInternalBlank);
  const renderedItems = items.map((item) => {
    let minNonLazyIndent: number | undefined;
    for (const c of item.contLines) {
      if (!c.blank && !c.lazy && c.indent >= item.minChildIndent) {
        if (minNonLazyIndent === undefined || c.indent < minNonLazyIndent) minNonLazyIndent = c.indent;
      }
    }
    const childDedent = minNonLazyIndent !== undefined ? Math.min(item.contentIndent, minNonLazyIndent) : item.contentIndent;
    const itemLines = [
      item.firstText,
      ...item.contLines.map((c) => (c.blank ? '' : c.lazy ? c.raw : stripIndent(c.raw, childDedent))),
    ];
    const blocks = parseBlocks(itemLines, options);
    const body = loose
      ? blocks.join('')
      : blocks.map((b) => (/^<p>[\s\S]*<\/p>$/.test(b) ? b.slice(3, -4) : b)).join('');
    return `<li>${body}</li>`;
  });

  if (listKind === 'ol') {
    const startAttr = listStart !== 1 ? ` start="${listStart}"` : '';
    return { html: `<ol${startAttr}>${renderedItems.join('')}</ol>`, nextIdx: i };
  }
  return { html: `<ul>${renderedItems.join('')}</ul>`, nextIdx: i };
}

function parseBlocks(lines: string[], options?: MarkdownRenderOptions): string[] {
  const out: string[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    if (!line.trim()) { i += 1; continue; }

    const fenceMatch = FENCE_OPEN_RE.exec(line);
    if (fenceMatch) {
      const fenceLen = fenceMatch[1]!.length;
      const lang = fenceMatch[2] ?? '';
      const closeRe = new RegExp(`^\\s*\`{${fenceLen},}\\s*$`);
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !closeRe.test(lines[i]!)) { codeLines.push(lines[i]!); i += 1; }
      const closed = i < lines.length;
      if (closed) i += 1;
      const rawSource = codeLines.join('\n');
      if (closed && lang.toLowerCase() === 'mermaid' && options?.renderMermaid) {
        const rendered = options.renderMermaid(rawSource);
        if (rendered?.svg) {
          const kind = rendered.kind || 'diagram';
          const safeKind = escapeHtml(kind);
          out.push(`<div class="mermaid-wrap" data-mermaid-kind="${safeKind}"><div class="mermaid-head"><span class="mermaid-label">mermaid · ${safeKind}</span><div class="mermaid-head-actions"><button type="button" class="mermaid-toggle-btn" aria-pressed="false">Code</button><button type="button" class="copy-code-btn">Copy</button></div></div><div class="mermaid-canvas" role="img" aria-label="Mermaid diagram (${safeKind})">${rendered.svg}</div><pre class="mermaid-source" hidden><code class="language-mermaid">${escapeHtml(rawSource)}</code></pre></div>`);
          continue;
        }
      }
      const codeBlock = `<pre><code${lang ? ` class="language-${escapeHtml(lang)}"` : ''}>${escapeHtml(rawSource)}</code></pre>`;
      out.push(`<div class="code-wrap"><div class="code-head"><span>${escapeHtml(lang || 'code')}</span><button type="button" class="copy-code-btn">Copy</button></div>${codeBlock}</div>`);
      continue;
    }

    const headMatch = HEADING_RE.exec(line);
    if (headMatch) {
      const lvl = headMatch[1]!.length;
      out.push(`<h${lvl}>${renderInline(headMatch[2]!.trim(), options)}</h${lvl}>`);
      i += 1;
      continue;
    }

    if (HR_RE.test(line)) { out.push('<hr>'); i += 1; continue; }

    if (/^>\s?/.test(line)) {
      const qLines: string[] = [];
      while (i < lines.length && /^>\s?/.test(lines[i]!)) { qLines.push(renderInline(lines[i]!.replace(/^>\s?/, ''), options)); i += 1; }
      out.push(`<blockquote>${qLines.join('<br>')}</blockquote>`);
      continue;
    }

    if (line.includes('|') && i + 1 < lines.length && TABLE_SEP_RE.test(lines[i + 1]!)) {
      const headers = splitTableRow(line);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i]!.trim() && lines[i]!.includes('|')) { rows.push(splitTableRow(lines[i]!)); i += 1; }
      const ths = headers.map((h) => `<th>${renderInline(h, options)}</th>`).join('');
      const trs = rows.map((r) => `<tr>${headers.map((_, c) => `<td>${renderInline(r[c] ?? '', options)}</td>`).join('')}</tr>`).join('');
      out.push(`<div class="table-wrap"><table><thead><tr>${ths}</tr></thead><tbody>${trs}</tbody></table></div>`);
      continue;
    }

    if (parseListMarker(line)) {
      const listRes = parseList(lines, i, options);
      out.push(listRes.html);
      i = listRes.nextIdx;
      continue;
    }

    const pLines: string[] = [];
    while (i < lines.length && !isBlockStarter(lines, i)) { pLines.push(renderInline(lines[i]!, options)); i += 1; }
    if (pLines.length > 0) out.push(`<p>${pLines.join('<br>')}</p>`);
    else i += 1;
  }

  return out;
}

/** Renders Markdown into an array of top-level XSS-safe HTML block strings for incremental DOM updates. */
export function renderMarkdownBlocks(md: string, options?: MarkdownRenderOptions): string[] {
  const normalized = md.replace(/\0/g, '').replace(/\r\n?/g, '\n');
  return parseBlocks(normalized.split('\n'), options);
}

/** Zero-dependency XSS-safe Markdown renderer with streaming partial-fence auto-closure. */
export function renderMarkdown(md: string, options?: MarkdownRenderOptions): string {
  return renderMarkdownBlocks(md, options).join('\n');
}
