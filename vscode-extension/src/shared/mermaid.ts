import { escapeHtml } from './markdown.js';

export type MermaidDiagramKind = 'flowchart' | 'sequence' | 'state' | 'class' | 'er';

export interface MermaidRenderResult {
  ok: true;
  kind: MermaidDiagramKind;
  svg: string;
}

export interface MermaidRenderFailure {
  ok: false;
  reason: string;
}

export type MermaidRenderOutcome = MermaidRenderResult | MermaidRenderFailure;

const MAX_SOURCE_CHARS = 20_000;
const MAX_NODES = 120;
const MAX_EDGES = 200;

type Direction = 'TD' | 'BT' | 'LR' | 'RL';
type NodeShape =
  | 'rect'
  | 'rounded'
  | 'stadium'
  | 'diamond'
  | 'circle'
  | 'database'
  | 'subroutine'
  | 'state-start'
  | 'state-end'
  | 'uml';
type EdgeStyle = 'solid' | 'dotted' | 'thick';
type ArrowKind =
  | 'none'
  | 'fill'
  | 'open'
  | 'hollow-triangle'
  | 'fill-diamond'
  | 'hollow-diamond'
  | 'cross'
  | 'er-one'
  | 'er-zero-one'
  | 'er-many'
  | 'er-zero-many';

interface GraphNode {
  id: string;
  label: string;
  shape: NodeShape;
  subgraphId?: string;
  members?: string[];
  stereotype?: string;
  cssClass?: string;
}

const ALLOWED_NODE_STATE_CLASSES: Record<string, string> = {
  active: 'mmd-state-active',
  done: 'mmd-state-done',
  failed: 'mmd-state-failed',
  blocked: 'mmd-state-blocked',
  idle: 'mmd-state-idle',
  queued: 'mmd-state-queued',
};

interface GraphEdge {
  from: string;
  to: string;
  label: string;
  style: EdgeStyle;
  startArrow: ArrowKind;
  endArrow: ArrowKind;
  layoutReverse?: boolean;
}

interface GraphSubgraph {
  id: string;
  title: string;
  parentId?: string;
}

interface Point {
  x: number;
  y: number;
}

interface PositionedNode {
  node: GraphNode;
  x: number;
  y: number;
  w: number;
  h: number;
  cx: number;
  cy: number;
  rank: number;
}

interface SubgraphBox {
  id: string;
  title: string;
  x: number;
  y: number;
  w: number;
  h: number;
  depth: number;
}

const VALID_DIRECTIONS = new Set(['TD', 'TB', 'BT', 'LR', 'RL']);
const SUPPORTED_HEADERS: Array<{ re: RegExp; kind: MermaidDiagramKind }> = [
  { re: /^(?:flowchart|graph)(?:\s+(TD|TB|BT|LR|RL))?(?:\s*;)?$/i, kind: 'flowchart' },
  { re: /^sequenceDiagram(?:\s*;)?$/i, kind: 'sequence' },
  { re: /^stateDiagram(?:-v2)?(?:\s*;)?$/i, kind: 'state' },
  { re: /^classDiagram(?:-v2)?(?:\s*;)?$/i, kind: 'class' },
  { re: /^erDiagram(?:\s*;)?$/i, kind: 'er' },
];

const n = (v: number): string => String(Math.round(v * 10) / 10);

function normalizeDirection(raw?: string): Direction {
  const up = (raw ?? 'TD').toUpperCase();
  if (up === 'TB' || up === 'TD') return 'TD';
  if (up === 'BT') return 'BT';
  if (up === 'LR') return 'LR';
  if (up === 'RL') return 'RL';
  return 'TD';
}

function unquote(raw: string): string {
  const t = raw.trim();
  if (t.length >= 2 && ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'")))) {
    return t.slice(1, -1).replace(/\\"/g, '"').replace(/\\'/g, "'");
  }
  return t;
}

function splitLabelLines(text: string): string[] {
  const normalized = text.replace(/\\n/g, '\n').replace(/<br\s*\/?>/gi, '\n');
  const parts = normalized.split('\n').map((p) => p.trimEnd());
  return parts.length > 0 ? parts : [''];
}

function charWidthFactor(cp: number): number {
  if (cp >= 0xff61 && cp <= 0xff9f) return 0.62;
  if (
    (cp >= 0x1100 && cp <= 0x11ff) ||
    (cp >= 0x2e80 && cp <= 0x9fff) ||
    (cp >= 0xac00 && cp <= 0xd7af) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    cp >= 0x1f000
  ) {
    return 1.05;
  }
  if (cp === 0x20 || cp === 0x69 || cp === 0x6c || cp === 0x49 || cp === 0x2e || cp === 0x2c || cp === 0x3a || cp === 0x3b || cp === 0x21 || cp === 0x7c || cp === 0x27) {
    return 0.38;
  }
  if (cp === 0x57 || cp === 0x4d || cp === 0x77 || cp === 0x6d || cp === 0x40 || cp === 0x25) {
    return 0.85;
  }
  return 0.62;
}

function measureLineWidth(line: string, fontSize: number): number {
  let units = 0;
  for (const ch of line) {
    const cp = ch.codePointAt(0) ?? 0x20;
    units += charWidthFactor(cp);
  }
  return units * fontSize;
}

function measureMultilineText(text: string, fontSize: number): { width: number; height: number; lines: string[] } {
  const lines = splitLabelLines(text);
  let maxW = 0;
  for (const line of lines) {
    const w = measureLineWidth(line, fontSize);
    if (w > maxW) maxW = w;
  }
  const lineHeight = fontSize * 1.35;
  return { width: maxW, height: lines.length * lineHeight, lines };
}

function renderMultilineText(
  lines: readonly string[],
  x: number,
  centerY: number,
  fontSize: number,
  cssClass: string,
  anchor: 'middle' | 'start' | 'end' = 'middle',
): string {
  const lh = fontSize * 1.35;
  const startY = centerY - ((lines.length - 1) * lh) / 2;
  const tspans = lines
    .map((line, idx) => {
      const y = idx === 0 ? startY : undefined;
      const yAttr = y !== undefined ? ` y="${n(y)}"` : ` dy="${n(lh)}"`;
      return `<tspan x="${n(x)}"${yAttr}>${escapeHtml(line || ' ')}</tspan>`;
    })
    .join('');
  return `<text class="${cssClass}" text-anchor="${anchor}" dominant-baseline="central">${tspans}</text>`;
}

function stripCommentOutsideQuotes(line: string): string {
  let quote: string | null = null;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (quote) {
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '%' && line[i + 1] === '%') {
      return line.slice(0, i);
    }
  }
  return line;
}

function preprocessLines(rawSource: string): string[] {
  const normalized = rawSource.replace(/\0/g, '').replace(/\r\n?/g, '\n');
  const rawLines = normalized.split('\n');
  let startIdx = 0;
  while (startIdx < rawLines.length && !stripCommentOutsideQuotes(rawLines[startIdx]!).trim()) {
    startIdx += 1;
  }
  if (startIdx < rawLines.length && rawLines[startIdx]!.trim() === '---') {
    let endFm = startIdx + 1;
    while (endFm < rawLines.length && rawLines[endFm]!.trim() !== '---') endFm += 1;
    if (endFm < rawLines.length) startIdx = endFm + 1;
  }
  const out: string[] = [];
  let inInitBlock = false;
  for (let i = startIdx; i < rawLines.length; i += 1) {
    let line = rawLines[i]!;
    if (inInitBlock) {
      const endInit = line.indexOf('%%');
      if (endInit >= 0) {
        line = line.slice(endInit + 2);
        inInitBlock = false;
      } else {
        continue;
      }
    }
    const initIdx = line.indexOf('%%{');
    if (initIdx >= 0) {
      const closeIdx = line.indexOf('}%%', initIdx + 3);
      if (closeIdx >= 0) {
        line = `${line.slice(0, initIdx)} ${line.slice(closeIdx + 3)}`;
      } else {
        line = line.slice(0, initIdx);
        inInitBlock = true;
      }
    }
    out.push(stripCommentOutsideQuotes(line).trim());
  }
  return out;
}

function splitStatementsOutsideDelims(line: string): string[] {
  const parts: string[] = [];
  let quote: string | null = null;
  let depth = 0;
  let start = 0;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (quote) {
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '[' || ch === '(' || ch === '{') {
      depth += 1;
    } else if (ch === ']' || ch === ')' || ch === '}') {
      if (depth > 0) depth -= 1;
    } else if (ch === ';' && depth === 0) {
      const seg = line.slice(start, i).trim();
      if (seg) parts.push(seg);
      start = i + 1;
    }
  }
  const tail = line.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

function computeNodeSize(node: GraphNode): { w: number; h: number } {
  if (node.shape === 'state-start') return { w: 18, h: 18 };
  if (node.shape === 'state-end') return { w: 22, h: 22 };
  if (node.shape === 'uml') {
    const headerText = node.stereotype ? `${node.stereotype}\n${node.label}` : node.label;
    const headM = measureMultilineText(headerText, 13);
    const members = node.members ?? [];
    let maxMemberW = 0;
    for (const m of members) {
      const mw = measureLineWidth(m, 11.5);
      if (mw > maxMemberW) maxMemberW = mw;
    }
    const w = Math.max(108, Math.ceil(Math.max(headM.width, maxMemberW) + 28));
    const headH = Math.max(30, Math.ceil(headM.height + 14));
    const memberH = members.length > 0 ? members.length * 16 + 12 : 0;
    return { w, h: headH + memberH };
  }

  const m = measureMultilineText(node.label, 13);
  const padX = node.shape === 'diamond' ? 42 : node.shape === 'stadium' || node.shape === 'subroutine' ? 36 : 28;
  const padY = node.shape === 'database' ? 26 : node.shape === 'diamond' ? 28 : 18;
  let w = Math.max(64, Math.ceil(m.width + padX));
  let h = Math.max(36, Math.ceil(m.height + padY));
  if (node.shape === 'circle') {
    const d = Math.max(w, h, 48);
    w = d;
    h = d;
  } else if (node.shape === 'diamond') {
    w = Math.max(76, Math.ceil(m.width * 1.45 + 34));
    h = Math.max(54, Math.ceil(m.height * 1.55 + 26));
  }
  return { w, h };
}

function renderArrowhead(tip: Point, fromPt: Point, kind: ArrowKind): string {
  if (kind === 'none') return '';
  const dx = tip.x - fromPt.x;
  const dy = tip.y - fromPt.y;
  const len = Math.hypot(dx, dy);
  if (len < 0.001) return '';
  const ux = dx / len;
  const uy = dy / len;
  const px = -uy;
  const py = ux;

  if (kind === 'fill' || kind === 'hollow-triangle') {
    const size = kind === 'hollow-triangle' ? 10 : 8.5;
    const halfW = kind === 'hollow-triangle' ? 5.5 : 4.2;
    const bx = tip.x - ux * size;
    const by = tip.y - uy * size;
    const p1 = `${n(tip.x)},${n(tip.y)}`;
    const p2 = `${n(bx + px * halfW)},${n(by + py * halfW)}`;
    const p3 = `${n(bx - px * halfW)},${n(by - py * halfW)}`;
    const cls = kind === 'hollow-triangle' ? 'mmd-arrow-hollow' : 'mmd-arrow-fill';
    return `<polygon class="${cls}" points="${p1} ${p2} ${p3}" />`;
  }

  if (kind === 'open') {
    const size = 8;
    const halfW = 4.5;
    const bx = tip.x - ux * size;
    const by = tip.y - uy * size;
    const p1 = `${n(bx + px * halfW)},${n(by + py * halfW)}`;
    const p2 = `${n(tip.x)},${n(tip.y)}`;
    const p3 = `${n(bx - px * halfW)},${n(by - py * halfW)}`;
    return `<polyline class="mmd-arrow-open" points="${p1} ${p2} ${p3}" />`;
  }

  if (kind === 'fill-diamond' || kind === 'hollow-diamond') {
    const halfL = 6.5;
    const halfW = 4.5;
    const midX = tip.x - ux * halfL;
    const midY = tip.y - uy * halfL;
    const backX = tip.x - ux * halfL * 2;
    const backY = tip.y - uy * halfL * 2;
    const pts = [
      `${n(tip.x)},${n(tip.y)}`,
      `${n(midX + px * halfW)},${n(midY + py * halfW)}`,
      `${n(backX)},${n(backY)}`,
      `${n(midX - px * halfW)},${n(midY - py * halfW)}`,
    ].join(' ');
    const cls = kind === 'fill-diamond' ? 'mmd-arrow-fill' : 'mmd-arrow-hollow';
    return `<polygon class="${cls}" points="${pts}" />`;
  }

  if (kind === 'cross') {
    const cx = tip.x - ux * 6;
    const cy = tip.y - uy * 6;
    return `<line class="mmd-arrow-open" x1="${n(cx - 4)}" y1="${n(cy - 4)}" x2="${n(cx + 4)}" y2="${n(cy + 4)}" /><line class="mmd-arrow-open" x1="${n(cx + 4)}" y1="${n(cy - 4)}" x2="${n(cx - 4)}" y2="${n(cy + 4)}" />`;
  }

  // ER crow's foot markers
  const parts: string[] = [];
  if (kind === 'er-one' || kind === 'er-zero-one') {
    const barDist = 5;
    const bx = tip.x - ux * barDist;
    const by = tip.y - uy * barDist;
    parts.push(`<line class="mmd-arrow-open" x1="${n(bx + px * 5)}" y1="${n(by + py * 5)}" x2="${n(bx - px * 5)}" y2="${n(by - py * 5)}" />`);
    if (kind === 'er-one') {
      const b2x = tip.x - ux * 9;
      const b2y = tip.y - uy * 9;
      parts.push(`<line class="mmd-arrow-open" x1="${n(b2x + px * 5)}" y1="${n(b2y + py * 5)}" x2="${n(b2x - px * 5)}" y2="${n(b2y - py * 5)}" />`);
    } else {
      const ox = tip.x - ux * 11;
      const oy = tip.y - uy * 11;
      parts.push(`<circle class="mmd-arrow-hollow" cx="${n(ox)}" cy="${n(oy)}" r="3.5" />`);
    }
  } else if (kind === 'er-many' || kind === 'er-zero-many') {
    const forkBaseX = tip.x - ux * 9;
    const forkBaseY = tip.y - uy * 9;
    parts.push(`<line class="mmd-arrow-open" x1="${n(forkBaseX)}" y1="${n(forkBaseY)}" x2="${n(tip.x + px * 5.5)}" y2="${n(tip.y + py * 5.5)}" />`);
    parts.push(`<line class="mmd-arrow-open" x1="${n(forkBaseX)}" y1="${n(forkBaseY)}" x2="${n(tip.x - px * 5.5)}" y2="${n(tip.y - py * 5.5)}" />`);
    if (kind === 'er-many') {
      parts.push(`<line class="mmd-arrow-open" x1="${n(forkBaseX + px * 5)}" y1="${n(forkBaseY + py * 5)}" x2="${n(forkBaseX - px * 5)}" y2="${n(forkBaseY - py * 5)}" />`);
    } else {
      const ox = tip.x - ux * 13;
      const oy = tip.y - uy * 13;
      parts.push(`<circle class="mmd-arrow-hollow" cx="${n(ox)}" cy="${n(oy)}" r="3.5" />`);
    }
  }
  return parts.join('');
}

function renderNodeSvg(pos: PositionedNode): string {
  const { node, x, y, w, h, cx, cy } = pos;
  const m = measureMultilineText(node.label, 13);
  const nodeCls = node.cssClass ? `mmd-node ${node.cssClass}` : 'mmd-node';

  switch (node.shape) {
    case 'state-start':
      return `<circle class="mmd-state-start" cx="${n(cx)}" cy="${n(cy)}" r="${n(w / 2)}" />`;
    case 'state-end':
      return `<circle class="mmd-state-end-outer" cx="${n(cx)}" cy="${n(cy)}" r="${n(w / 2)}" /><circle class="mmd-state-end-inner" cx="${n(cx)}" cy="${n(cy)}" r="${n(w / 4)}" />`;
    case 'rounded':
      return `<rect class="${nodeCls}" x="${n(x)}" y="${n(y)}" width="${n(w)}" height="${n(h)}" rx="10" ry="10" />${renderMultilineText(m.lines, cx, cy, 13, 'mmd-node-label')}`;
    case 'stadium': {
      const r = h / 2;
      return `<rect class="${nodeCls}" x="${n(x)}" y="${n(y)}" width="${n(w)}" height="${n(h)}" rx="${n(r)}" ry="${n(r)}" />${renderMultilineText(m.lines, cx, cy, 13, 'mmd-node-label')}`;
    }
    case 'circle':
      return `<circle class="${nodeCls}" cx="${n(cx)}" cy="${n(cy)}" r="${n(w / 2)}" />${renderMultilineText(m.lines, cx, cy, 13, 'mmd-node-label')}`;
    case 'diamond': {
      const pts = `${n(cx)},${n(y)} ${n(x + w)},${n(cy)} ${n(cx)},${n(y + h)} ${n(x)},${n(cy)}`;
      return `<polygon class="${nodeCls}" points="${pts}" />${renderMultilineText(m.lines, cx, cy, 13, 'mmd-node-label')}`;
    }
    case 'database': {
      const ry = 7;
      const bodyPath = `M ${n(x)} ${n(y + ry)} L ${n(x)} ${n(y + h - ry)} A ${n(w / 2)} ${n(ry)} 0 0 0 ${n(x + w)} ${n(y + h - ry)} L ${n(x + w)} ${n(y + ry)} Z`;
      const topEllipse = `M ${n(x)} ${n(y + ry)} A ${n(w / 2)} ${n(ry)} 0 1 0 ${n(x + w)} ${n(y + ry)} A ${n(w / 2)} ${n(ry)} 0 1 0 ${n(x)} ${n(y + ry)}`;
      return `<path class="${nodeCls}" d="${bodyPath}" /><path class="${nodeCls}" d="${topEllipse}" />${renderMultilineText(m.lines, cx, cy + 3, 13, 'mmd-node-label')}`;
    }
    case 'subroutine': {
      const inset = 7;
      return `<rect class="${nodeCls}" x="${n(x)}" y="${n(y)}" width="${n(w)}" height="${n(h)}" rx="3" ry="3" /><line class="mmd-node-divider" x1="${n(x + inset)}" y1="${n(y)}" x2="${n(x + inset)}" y2="${n(y + h)}" /><line class="mmd-node-divider" x1="${n(x + w - inset)}" y1="${n(y)}" x2="${n(x + w - inset)}" y2="${n(y + h)}" />${renderMultilineText(m.lines, cx, cy, 13, 'mmd-node-label')}`;
    }
    case 'uml': {
      const headerText = node.stereotype ? `${node.stereotype}\n${node.label}` : node.label;
      const headM = measureMultilineText(headerText, 13);
      const headH = Math.max(30, Math.ceil(headM.height + 14));
      const members = node.members ?? [];
      const parts = [
        `<rect class="${nodeCls}" x="${n(x)}" y="${n(y)}" width="${n(w)}" height="${n(h)}" rx="4" ry="4" />`,
        renderMultilineText(headM.lines, cx, y + headH / 2, 13, 'mmd-node-label'),
      ];
      if (members.length > 0) {
        parts.push(`<line class="mmd-node-divider" x1="${n(x)}" y1="${n(y + headH)}" x2="${n(x + w)}" y2="${n(y + headH)}" />`);
        members.forEach((mem, idx) => {
          const my = y + headH + 13 + idx * 16;
          parts.push(`<text class="mmd-member-text" x="${n(x + 10)}" y="${n(my)}" text-anchor="start" dominant-baseline="central">${escapeHtml(mem)}</text>`);
        });
      }
      return parts.join('');
    }
    default:
      return `<rect class="${nodeCls}" x="${n(x)}" y="${n(y)}" width="${n(w)}" height="${n(h)}" rx="4" ry="4" />${renderMultilineText(m.lines, cx, cy, 13, 'mmd-node-label')}`;
  }
}

function layoutAndRenderGraph(
  kind: MermaidDiagramKind,
  nodesMap: Map<string, GraphNode>,
  edges: GraphEdge[],
  subgraphs: Map<string, GraphSubgraph>,
  direction: Direction,
): MermaidRenderOutcome {
  if (nodesMap.size === 0) return { ok: false, reason: `No nodes found in ${kind} diagram` };
  if (nodesMap.size > MAX_NODES) return { ok: false, reason: `Diagram exceeds max node limit (${MAX_NODES})` };
  if (edges.length > MAX_EDGES) return { ok: false, reason: `Diagram exceeds max edge limit (${MAX_EDGES})` };

  const nodeIds = Array.from(nodesMap.keys());
  const sizes = new Map<string, { w: number; h: number }>();
  for (const id of nodeIds) {
    sizes.set(id, computeNodeSize(nodesMap.get(id)!));
  }

  // Identify back-edges via deterministic iterative DFS so cyclic graphs always lay out cleanly.
  const dagOut = new Map<string, string[]>();
  for (const id of nodeIds) dagOut.set(id, []);
  const adj = new Map<string, Array<{ to: string; edgeIdx: number }>>();
  for (const id of nodeIds) adj.set(id, []);
  edges.forEach((e, idx) => {
    const u = e.layoutReverse ? e.to : e.from;
    const v = e.layoutReverse ? e.from : e.to;
    adj.get(u)?.push({ to: v, edgeIdx: idx });
  });

  const color = new Map<string, 0 | 1 | 2>(); // 0=unvisited, 1=visiting, 2=done
  const backEdgeSet = new Set<number>();
  for (const startId of nodeIds) {
    if ((color.get(startId) ?? 0) !== 0) continue;
    const stack: Array<{ id: string; nextIdx: number }> = [{ id: startId, nextIdx: 0 }];
    color.set(startId, 1);
    while (stack.length > 0) {
      const top = stack[stack.length - 1]!;
      const list = adj.get(top.id) ?? [];
      if (top.nextIdx >= list.length) {
        color.set(top.id, 2);
        stack.pop();
        continue;
      }
      const next = list[top.nextIdx]!;
      top.nextIdx += 1;
      if (next.to === top.id) {
        backEdgeSet.add(next.edgeIdx);
        continue;
      }
      const c = color.get(next.to) ?? 0;
      if (c === 1) {
        backEdgeSet.add(next.edgeIdx);
      } else if (c === 0) {
        color.set(next.to, 1);
        stack.push({ id: next.to, nextIdx: 0 });
      }
    }
  }

  const indeg = new Map<string, number>();
  for (const id of nodeIds) indeg.set(id, 0);
  edges.forEach((e, idx) => {
    if (backEdgeSet.has(idx)) return;
    const u = e.layoutReverse ? e.to : e.from;
    const v = e.layoutReverse ? e.from : e.to;
    if (u === v) return;
    dagOut.get(u)!.push(v);
    indeg.set(v, (indeg.get(v) ?? 0) + 1);
  });

  const rank = new Map<string, number>();
  const queue: string[] = [];
  for (const id of nodeIds) {
    rank.set(id, 0);
    if ((indeg.get(id) ?? 0) === 0) queue.push(id);
  }
  while (queue.length > 0) {
    const u = queue.shift()!;
    const ru = rank.get(u) ?? 0;
    for (const v of dagOut.get(u) ?? []) {
      if ((rank.get(v) ?? 0) < ru + 1) rank.set(v, ru + 1);
      const nextDeg = (indeg.get(v) ?? 1) - 1;
      indeg.set(v, nextDeg);
      if (nextDeg === 0) queue.push(v);
    }
  }

  const maxRank = Math.max(0, ...rank.values());
  const layers: string[][] = Array.from({ length: maxRank + 1 }, () => []);
  for (const id of nodeIds) {
    layers[rank.get(id) ?? 0]!.push(id);
  }

  const horizontal = direction === 'LR' || direction === 'RL';
  const subgraphOrder = new Map<string, number>();
  let sgIdx = 0;
  for (const k of subgraphs.keys()) {
    subgraphOrder.set(k, sgIdx);
    sgIdx += 1;
  }

  // Group nodes in each layer by subgraph then deterministic barycenter
  const orderIdx = new Map<string, number>();
  layers.forEach((layer) => {
    layer.sort((a, b) => {
      const sa = nodesMap.get(a)?.subgraphId;
      const sb = nodesMap.get(b)?.subgraphId;
      const oa = sa ? (subgraphOrder.get(sa) ?? 9999) : 9999;
      const ob = sb ? (subgraphOrder.get(sb) ?? 9999) : 9999;
      if (oa !== ob) return oa - ob;
      return nodeIds.indexOf(a) - nodeIds.indexOf(b);
    });
    layer.forEach((id, idx) => orderIdx.set(id, idx));
  });

  const dagIn = new Map<string, string[]>();
  for (const id of nodeIds) dagIn.set(id, []);
  for (const [u, targets] of dagOut.entries()) {
    for (const v of targets) dagIn.get(v)!.push(u);
  }
  for (let sweep = 0; sweep < 2; sweep += 1) {
    for (let r = 1; r <= maxRank; r += 1) {
      const layer = layers[r]!;
      const bary = new Map<string, number>();
      layer.forEach((id, idx) => {
        const preds = dagIn.get(id) ?? [];
        if (preds.length === 0) bary.set(id, idx);
        else bary.set(id, preds.reduce((s, p) => s + (orderIdx.get(p) ?? 0), 0) / preds.length);
      });
      layer.sort((a, b) => {
        const sa = nodesMap.get(a)?.subgraphId ?? '';
        const sb = nodesMap.get(b)?.subgraphId ?? '';
        if (sa !== sb) {
          const oa = sa ? (subgraphOrder.get(sa) ?? 9999) : 9999;
          const ob = sb ? (subgraphOrder.get(sb) ?? 9999) : 9999;
          if (oa !== ob) return oa - ob;
        }
        return (bary.get(a) ?? 0) - (bary.get(b) ?? 0);
      });
      layer.forEach((id, idx) => orderIdx.set(id, idx));
    }
  }

  const hasEdgeLabels = edges.some((e) => e.label.length > 0);
  const RANK_GAP = hasEdgeLabels ? 64 : 50;
  const NODE_GAP = 32;
  const SUBGRAPH_EXTRA_GAP = subgraphs.size > 0 ? 22 : 0;

  // Logical coordinates: main = rank direction, cross = within rank
  const layerMainPos: number[] = [];
  const layerMainSize: number[] = [];
  let curMain = 0;
  for (let r = 0; r <= maxRank; r += 1) {
    const layer = layers[r]!;
    const maxM = Math.max(
      36,
      ...layer.map((id) => {
        const sz = sizes.get(id)!;
        return horizontal ? sz.w : sz.h;
      }),
    );
    layerMainPos.push(curMain);
    layerMainSize.push(maxM);
    const hasSgBoundary =
      r < maxRank &&
      (layer.some((id) => nodesMap.get(id)?.subgraphId !== undefined) ||
        layers[r + 1]!.some((id) => nodesMap.get(id)?.subgraphId !== undefined));
    curMain += maxM + RANK_GAP + (hasSgBoundary ? SUBGRAPH_EXTRA_GAP : 0);
  }
  const totalMain = Math.max(0, curMain - RANK_GAP - (subgraphs.size > 0 ? SUBGRAPH_EXTRA_GAP : 0));

  const layerCrossTotal: number[] = [];
  const nodeMainCenter = new Map<string, number>();
  const nodeCrossCenter = new Map<string, number>();

  for (let r = 0; r <= maxRank; r += 1) {
    const layer = layers[r]!;
    const mCenter = layerMainPos[r]! + layerMainSize[r]! / 2;
    let curCross = 0;
    let prevSg: string | undefined;
    for (let idx = 0; idx < layer.length; idx += 1) {
      const id = layer[idx]!;
      const sg = nodesMap.get(id)?.subgraphId;
      if (idx > 0 && sg !== prevSg) curCross += SUBGRAPH_EXTRA_GAP;
      const sz = sizes.get(id)!;
      const crossSize = horizontal ? sz.h : sz.w;
      nodeMainCenter.set(id, mCenter);
      nodeCrossCenter.set(id, curCross + crossSize / 2);
      curCross += crossSize + NODE_GAP;
      prevSg = sg;
    }
    layerCrossTotal.push(Math.max(0, curCross - NODE_GAP));
  }

  const maxCross = Math.max(0, ...layerCrossTotal);
  for (let r = 0; r <= maxRank; r += 1) {
    const shift = (maxCross - layerCrossTotal[r]!) / 2;
    for (const id of layers[r]!) {
      nodeCrossCenter.set(id, nodeCrossCenter.get(id)! + shift);
    }
  }

  // Convert logical (main, cross) to (cx, cy) based on direction
  const posMap = new Map<string, PositionedNode>();
  for (const id of nodeIds) {
    const node = nodesMap.get(id)!;
    const sz = sizes.get(id)!;
    const m = nodeMainCenter.get(id)!;
    const c = nodeCrossCenter.get(id)!;
    let cx = horizontal ? m : c;
    let cy = horizontal ? c : m;
    if (direction === 'BT') cy = totalMain - m;
    else if (direction === 'RL') cx = totalMain - m;
    posMap.set(id, {
      node,
      x: cx - sz.w / 2,
      y: cy - sz.h / 2,
      w: sz.w,
      h: sz.h,
      cx,
      cy,
      rank: rank.get(id) ?? 0,
    });
  }

  // Compute subgraph bounding boxes bottom-up (children first)
  const sgDepth = new Map<string, number>();
  const getSgDepth = (id: string): number => {
    const cached = sgDepth.get(id);
    if (cached !== undefined) return cached;
    const sg = subgraphs.get(id);
    const d = sg?.parentId ? getSgDepth(sg.parentId) + 1 : 0;
    sgDepth.set(id, d);
    return d;
  };
  for (const id of subgraphs.keys()) getSgDepth(id);

  const sgIdsBottomUp = Array.from(subgraphs.keys()).sort((a, b) => (sgDepth.get(b) ?? 0) - (sgDepth.get(a) ?? 0));
  const sgBoxes = new Map<string, SubgraphBox>();
  for (const sgId of sgIdsBottomUp) {
    const sg = subgraphs.get(sgId)!;
    let minX = Number.POSITIVE_INFINITY;
    let minY = Number.POSITIVE_INFINITY;
    let maxX = Number.NEGATIVE_INFINITY;
    let maxY = Number.NEGATIVE_INFINITY;
    for (const p of posMap.values()) {
      if (p.node.subgraphId === sgId) {
        minX = Math.min(minX, p.x);
        minY = Math.min(minY, p.y);
        maxX = Math.max(maxX, p.x + p.w);
        maxY = Math.max(maxY, p.y + p.h);
      }
    }
    for (const [childId, childSg] of subgraphs.entries()) {
      if (childSg.parentId === sgId) {
        const cb = sgBoxes.get(childId);
        if (cb) {
          minX = Math.min(minX, cb.x);
          minY = Math.min(minY, cb.y);
          maxX = Math.max(maxX, cb.x + cb.w);
          maxY = Math.max(maxY, cb.y + cb.h);
        }
      }
    }
    if (!Number.isFinite(minX)) continue;
    const titleW = measureLineWidth(sg.title, 11.5) + 28;
    const padX = 16;
    const padTop = 30;
    const padBot = 14;
    const boxW = Math.max(maxX - minX + padX * 2, titleW);
    const boxH = maxY - minY + padTop + padBot;
    const boxX = (minX + maxX) / 2 - boxW / 2;
    const boxY = minY - padTop;
    sgBoxes.set(sgId, {
      id: sgId,
      title: sg.title,
      x: boxX,
      y: boxY,
      w: boxW,
      h: boxH,
      depth: sgDepth.get(sgId) ?? 0,
    });
  }

  // Route edges and determine bounding box
  let minBoundX = 0;
  let minBoundY = 0;
  let maxBoundX = 0;
  let maxBoundY = 0;
  const expandBounds = (x: number, y: number): void => {
    minBoundX = Math.min(minBoundX, x);
    minBoundY = Math.min(minBoundY, y);
    maxBoundX = Math.max(maxBoundX, x);
    maxBoundY = Math.max(maxBoundY, y);
  };
  for (const p of posMap.values()) {
    expandBounds(p.x, p.y);
    expandBounds(p.x + p.w, p.y + p.h);
  }
  for (const b of sgBoxes.values()) {
    expandBounds(b.x, b.y);
    expandBounds(b.x + b.w, b.y + b.h);
  }

  const edgeSvgs: string[] = [];
  const labelSvgs: string[] = [];
  const globalMaxRight = Math.max(...Array.from(posMap.values(), (p) => p.x + p.w), ...Array.from(sgBoxes.values(), (b) => b.x + b.w));
  const globalMaxBottom = Math.max(...Array.from(posMap.values(), (p) => p.y + p.h), ...Array.from(sgBoxes.values(), (b) => b.y + b.h));
  let backChannelIdx = 0;

  for (let i = 0; i < edges.length; i += 1) {
    const e = edges[i]!;
    const fromP = posMap.get(e.from)!;
    const toP = posMap.get(e.to)!;
    const cls = `mmd-edge${e.style === 'dotted' ? ' mmd-edge-dotted' : e.style === 'thick' ? ' mmd-edge-thick' : ''}`;

    let pathD = '';
    let startPt: Point;
    let startTangentFrom: Point;
    let endPt: Point;
    let endTangentFrom: Point;
    let labelPt: Point;

    if (e.from === e.to) {
      const loopW = 34;
      const sx = fromP.x + fromP.w;
      const sy = fromP.cy - 8;
      const ex = fromP.x + fromP.w;
      const ey = fromP.cy + 8;
      const rx = sx + loopW;
      pathD = `M ${n(sx)} ${n(sy)} C ${n(rx)} ${n(sy - 12)}, ${n(rx)} ${n(ey + 12)}, ${n(ex)} ${n(ey)}`;
      startPt = { x: sx, y: sy };
      startTangentFrom = { x: sx + 12, y: sy };
      endPt = { x: ex, y: ey };
      endTangentFrom = { x: ex + 12, y: ey };
      labelPt = { x: rx + 12, y: fromP.cy };
      expandBounds(rx + 8, sy - 14);
      expandBounds(rx + 8, ey + 14);
    } else if (backEdgeSet.has(i)) {
      backChannelIdx += 1;
      const offset = 22 + backChannelIdx * 16;
      if (horizontal) {
        const laneY = globalMaxBottom + offset;
        const sx = fromP.cx;
        const sy = fromP.y + fromP.h;
        const ex = toP.cx;
        const ey = toP.y + toP.h;
        pathD = `M ${n(sx)} ${n(sy)} L ${n(sx)} ${n(laneY)} L ${n(ex)} ${n(laneY)} L ${n(ex)} ${n(ey)}`;
        startPt = { x: sx, y: sy };
        startTangentFrom = { x: sx, y: laneY };
        endPt = { x: ex, y: ey };
        endTangentFrom = { x: ex, y: laneY };
        labelPt = { x: (sx + ex) / 2, y: laneY };
        expandBounds(Math.max(sx, ex), laneY + 12);
      } else {
        const laneX = globalMaxRight + offset;
        const sx = fromP.x + fromP.w;
        const sy = fromP.cy;
        const ex = toP.x + toP.w;
        const ey = toP.cy;
        pathD = `M ${n(sx)} ${n(sy)} L ${n(laneX)} ${n(sy)} L ${n(laneX)} ${n(ey)} L ${n(ex)} ${n(ey)}`;
        startPt = { x: sx, y: sy };
        startTangentFrom = { x: laneX, y: sy };
        endPt = { x: ex, y: ey };
        endTangentFrom = { x: laneX, y: ey };
        labelPt = { x: laneX, y: (sy + ey) / 2 };
        expandBounds(laneX + 12, Math.max(sy, ey));
      }
    } else {
      if (horizontal) {
        const goRight = direction === 'LR' ? fromP.cx <= toP.cx : fromP.cx < toP.cx;
        const sx = goRight ? fromP.x + fromP.w : fromP.x;
        const ex = goRight ? toP.x : toP.x + toP.w;
        const sy = fromP.cy;
        const ey = toP.cy;
        const midX = (sx + ex) / 2;
        pathD = `M ${n(sx)} ${n(sy)} C ${n(midX)} ${n(sy)}, ${n(midX)} ${n(ey)}, ${n(ex)} ${n(ey)}`;
        startPt = { x: sx, y: sy };
        startTangentFrom = { x: midX, y: sy };
        endPt = { x: ex, y: ey };
        endTangentFrom = { x: Math.abs(midX - ex) < 1 ? sx : midX, y: Math.abs(sy - ey) < 2 ? sy : ey };
        labelPt = { x: midX, y: (sy + ey) / 2 };
      } else {
        const goDown = direction === 'TD' ? fromP.cy <= toP.cy : fromP.cy < toP.cy;
        const sx = fromP.cx;
        const ex = toP.cx;
        const sy = goDown ? fromP.y + fromP.h : fromP.y;
        const ey = goDown ? toP.y : toP.y + toP.h;
        const midY = (sy + ey) / 2;
        pathD = `M ${n(sx)} ${n(sy)} C ${n(sx)} ${n(midY)}, ${n(ex)} ${n(midY)}, ${n(ex)} ${n(ey)}`;
        startPt = { x: sx, y: sy };
        startTangentFrom = { x: sx, y: midY };
        endPt = { x: ex, y: ey };
        endTangentFrom = { x: Math.abs(sx - ex) < 2 ? sx : ex, y: Math.abs(midY - ey) < 1 ? sy : midY };
        labelPt = { x: (sx + ex) / 2, y: midY };
      }
    }

    edgeSvgs.push(`<path class="${cls}" d="${pathD}" />`);
    if (e.startArrow !== 'none') edgeSvgs.push(renderArrowhead(startPt, startTangentFrom, e.startArrow));
    if (e.endArrow !== 'none') edgeSvgs.push(renderArrowhead(endPt, endTangentFrom, e.endArrow));

    if (e.label) {
      const lm = measureMultilineText(e.label, 11);
      const lw = Math.max(24, Math.ceil(lm.width + 14));
      const lh = Math.max(18, Math.ceil(lm.height + 6));
      const lx = labelPt.x - lw / 2;
      const ly = labelPt.y - lh / 2;
      expandBounds(lx, ly);
      expandBounds(lx + lw, ly + lh);
      labelSvgs.push(
        `<rect class="mmd-edge-label-bg" x="${n(lx)}" y="${n(ly)}" width="${n(lw)}" height="${n(lh)}" rx="4" ry="4" />${renderMultilineText(lm.lines, labelPt.x, labelPt.y, 11, 'mmd-edge-label')}`,
      );
    }
  }

  const PAD = 20;
  const shiftX = PAD - minBoundX;
  const shiftY = PAD - minBoundY;
  const svgW = Math.max(120, Math.ceil(maxBoundX - minBoundX + PAD * 2));
  const svgH = Math.max(80, Math.ceil(maxBoundY - minBoundY + PAD * 2));

  const sgTopDown = Array.from(sgBoxes.values()).sort((a, b) => a.depth - b.depth);
  const sgMarkup = sgTopDown
    .map(
      (b) =>
        `<rect class="mmd-subgraph" x="${n(b.x)}" y="${n(b.y)}" width="${n(b.w)}" height="${n(b.h)}" rx="6" ry="6" /><text class="mmd-subgraph-title" x="${n(b.x + 10)}" y="${n(b.y + 15)}" text-anchor="start" dominant-baseline="central">${escapeHtml(b.title)}</text>`,
    )
    .join('');
  const nodeMarkup = nodeIds.map((id) => renderNodeSvg(posMap.get(id)!)).join('');

  const svg = `<svg class="mmd-svg mmd-${kind}" viewBox="0 0 ${svgW} ${svgH}" width="${svgW}" height="${svgH}" role="img" xmlns="http://www.w3.org/2000/svg"><g transform="translate(${n(shiftX)},${n(shiftY)})">${sgMarkup}${edgeSvgs.join('')}${nodeMarkup}${labelSvgs.join('')}</g></svg>`;
  return { ok: true, kind, svg };
}

// ============================================================================
// 1. Flowchart / Graph Parser
// ============================================================================

interface ParsedNodeToken {
  id: string;
  label?: string;
  shape?: NodeShape;
  cssClass?: string;
  nextIdx: number;
}

function scanBalancedBracket(text: string, openIdx: number, openSeq: string, closeSeq: string): { content: string; endIdx: number } | null {
  let i = openIdx + openSeq.length;
  let quote: string | null = null;
  let singleDepth = openSeq.length === 1 ? 1 : 0;
  const openCh = openSeq[0]!;
  const closeCh = closeSeq[closeSeq.length - 1]!;

  while (i < text.length) {
    const ch = text[i]!;
    if (quote) {
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      i += 1;
      continue;
    }
    if (openSeq.length === 2) {
      if (text.startsWith(closeSeq, i)) {
        return { content: text.slice(openIdx + 2, i), endIdx: i + 2 };
      }
      i += 1;
    } else {
      if (ch === openCh) singleDepth += 1;
      else if (ch === closeCh) {
        singleDepth -= 1;
        if (singleDepth === 0) {
          return { content: text.slice(openIdx + 1, i), endIdx: i + 1 };
        }
      }
      i += 1;
    }
  }
  return null;
}

function isFlowchartEdgeStart(str: string, i: number): boolean {
  const rest = str.slice(i);
  return /^(?:<--|<==|<-\.|--+|==+|-\.)/.test(rest);
}

function parseFlowchartNodeToken(str: string, start: number): ParsedNodeToken | null {
  let i = start;
  while (i < str.length && /\s/.test(str[i]!)) i += 1;
  if (i >= str.length) return null;

  const idStart = i;
  while (i < str.length) {
    const ch = str[i]!;
    if (/[\s\[(\{&;:]/.test(ch)) break;
    if (isFlowchartEdgeStart(str, i)) break;
    i += 1;
  }
  const id = str.slice(idStart, i).trim();
  if (!id || !/^[A-Za-z0-9_.\-]+$/.test(id)) return null;

  let label: string | undefined;
  let shape: NodeShape | undefined;

  const rest = str.slice(i);
  const shapeSpecs: Array<{ open: string; close: string; shape: NodeShape }> = [
    { open: '([', close: '])', shape: 'stadium' },
    { open: '((', close: '))', shape: 'circle' },
    { open: '[(', close: ')]', shape: 'database' },
    { open: '[[', close: ']]', shape: 'subroutine' },
    { open: '{{', close: '}}', shape: 'diamond' },
    { open: '[', close: ']', shape: 'rect' },
    { open: '(', close: ')', shape: 'rounded' },
    { open: '{', close: '}', shape: 'diamond' },
  ];
  for (const spec of shapeSpecs) {
    if (rest.startsWith(spec.open)) {
      const scanned = scanBalancedBracket(str, i, spec.open, spec.close);
      if (!scanned) return null;
      label = unquote(scanned.content);
      shape = spec.shape;
      i = scanned.endIdx;
      break;
    }
  }

  // Optional :::className
  let cssClass: string | undefined;
  const clsMatch = /^:::([A-Za-z0-9_-]+)/.exec(str.slice(i));
  if (clsMatch) {
    i += clsMatch[0].length;
    const rawCls = clsMatch[1]!.toLowerCase();
    cssClass = Object.prototype.hasOwnProperty.call(ALLOWED_NODE_STATE_CLASSES, rawCls)
      ? ALLOWED_NODE_STATE_CLASSES[rawCls]
      : undefined;
  }

  return {
    id,
    ...(label !== undefined ? { label } : {}),
    ...(shape !== undefined ? { shape } : {}),
    ...(cssClass !== undefined ? { cssClass } : {}),
    nextIdx: i,
  };
}

interface ParsedFlowEdge {
  style: EdgeStyle;
  startArrow: ArrowKind;
  endArrow: ArrowKind;
  label: string;
  nextIdx: number;
}

function parseFlowchartEdgeOp(str: string, start: number): ParsedFlowEdge | null {
  let i = start;
  while (i < str.length && /\s/.test(str[i]!)) i += 1;
  const rest = str.slice(i);
  if (!rest) return null;

  // Mid-arrow text forms: `-- label -->`, `-- label ---`, `-. label .->`, `== label ==>`
  const midPatterns: Array<{
    re: RegExp;
    style: EdgeStyle;
    isArrow: (tail: string) => boolean;
  }> = [
    { re: /^--\s+((?:"[^"]*"|[^-\n])+?)\s+(--+>|---+)/, style: 'solid', isArrow: (t) => t.endsWith('>') },
    { re: /^--((?:"[^"]*"|[^-\s>][^-\n]*?))(--+>|---+)/, style: 'solid', isArrow: (t) => t.endsWith('>') },
    { re: /^-\.\s*((?:"[^"]*"|[^.\n]+?))\s*(\.-+>|\.-+)/, style: 'dotted', isArrow: (t) => t.endsWith('>') },
    { re: /^==\s*((?:"[^"]*"|[^=\n]+?))\s*(==+>|===+)/, style: 'thick', isArrow: (t) => t.endsWith('>') },
  ];
  for (const mp of midPatterns) {
    const m = mp.re.exec(rest);
    if (m) {
      return {
        style: mp.style,
        startArrow: 'none',
        endArrow: mp.isArrow(m[2]!) ? 'fill' : 'none',
        label: unquote(m[1]!),
        nextIdx: i + m[0].length,
      };
    }
  }

  const simpleOps: Array<{ re: RegExp; style: EdgeStyle; startArrow: ArrowKind; endArrow: ArrowKind }> = [
    { re: /^<-\.+->/, style: 'dotted', startArrow: 'fill', endArrow: 'fill' },
    { re: /^<--+>/, style: 'solid', startArrow: 'fill', endArrow: 'fill' },
    { re: /^<==+>/, style: 'thick', startArrow: 'fill', endArrow: 'fill' },
    { re: /^-\.+->/, style: 'dotted', startArrow: 'none', endArrow: 'fill' },
    { re: /^-\.-+/, style: 'dotted', startArrow: 'none', endArrow: 'none' },
    { re: /^--+>/, style: 'solid', startArrow: 'none', endArrow: 'fill' },
    { re: /^---+/, style: 'solid', startArrow: 'none', endArrow: 'none' },
    { re: /^==+>/, style: 'thick', startArrow: 'none', endArrow: 'fill' },
    { re: /^===+/, style: 'thick', startArrow: 'none', endArrow: 'none' },
  ];
  for (const op of simpleOps) {
    const m = op.re.exec(rest);
    if (!m) continue;
    let next = i + m[0].length;
    let label = '';
    const pipeMatch = /^\s*\|\s*([^|]*?)\s*\|/.exec(str.slice(next));
    if (pipeMatch) {
      label = unquote(pipeMatch[1]!);
      next += pipeMatch[0].length;
    }
    return {
      style: op.style,
      startArrow: op.startArrow,
      endArrow: op.endArrow,
      label,
      nextIdx: next,
    };
  }
  return null;
}

function parseFlowchart(lines: string[], headerDir: string | undefined): MermaidRenderOutcome {
  let direction = normalizeDirection(headerDir);
  const nodesMap = new Map<string, GraphNode>();
  const edges: GraphEdge[] = [];
  const subgraphs = new Map<string, GraphSubgraph>();
  const sgStack: string[] = [];
  const pendingClasses = new Map<string, string>();
  let sgAutoSeq = 0;
  let inAccDescr = false;

  const ensureNode = (tok: ParsedNodeToken): string => {
    const existing = nodesMap.get(tok.id);
    const activeSg = sgStack.at(-1);
    if (!existing) {
      const created: GraphNode = {
        id: tok.id,
        label: tok.label ?? tok.id,
        shape: tok.shape ?? 'rect',
        ...(activeSg ? { subgraphId: activeSg } : {}),
        ...(tok.cssClass ? { cssClass: tok.cssClass } : {}),
      };
      nodesMap.set(tok.id, created);
    } else {
      if (tok.label !== undefined) existing.label = tok.label;
      if (tok.shape !== undefined) existing.shape = tok.shape;
      if (tok.cssClass !== undefined) existing.cssClass = tok.cssClass;
      if (!existing.subgraphId && activeSg) existing.subgraphId = activeSg;
    }
    return tok.id;
  };

  for (const rawLine of lines) {
    if (!rawLine) continue;
    if (inAccDescr) {
      if (rawLine.includes('}')) inAccDescr = false;
      continue;
    }
    if (/^accDescr\s*\{/i.test(rawLine)) {
      if (!rawLine.includes('}')) inAccDescr = true;
      continue;
    }

    for (const stmt of splitStatementsOutsideDelims(rawLine)) {
      const classAssign = /^class\s+([A-Za-z0-9_.,\-\s]+?)\s+([A-Za-z0-9_-]+)$/i.exec(stmt);
      if (classAssign) {
        const rawCls = classAssign[2]!.toLowerCase();
        const safeCls = Object.prototype.hasOwnProperty.call(ALLOWED_NODE_STATE_CLASSES, rawCls)
          ? ALLOWED_NODE_STATE_CLASSES[rawCls]
          : undefined;
        if (safeCls) {
          for (const idPart of classAssign[1]!.split(',')) {
            const nodeId = idPart.trim();
            if (nodeId) pendingClasses.set(nodeId, safeCls);
          }
        }
        continue;
      }
      if (/^(?:classDef|class|style|linkStyle|click|accTitle|accDescr|title)\b/i.test(stmt)) continue;

      const dirMatch = /^direction\s+([A-Za-z]{2})$/i.exec(stmt);
      if (dirMatch) {
        const candidate = dirMatch[1]!.toUpperCase();
        if (!VALID_DIRECTIONS.has(candidate)) return { ok: false, reason: `Invalid direction: ${candidate}` };
        if (sgStack.length === 0) direction = normalizeDirection(candidate);
        continue;
      }

      if (/^subgraph\b/i.test(stmt)) {
        const rest = stmt.slice('subgraph'.length).trim();
        if (!rest) return { ok: false, reason: 'Empty subgraph declaration' };
        let sgId: string;
        let sgTitle: string;
        const bracketMatch = /^([^\s\[]+)\s*\[([\s\S]+)\]$/.exec(rest);
        if (bracketMatch) {
          sgId = bracketMatch[1]!;
          sgTitle = unquote(bracketMatch[2]!);
        } else if (rest.startsWith('"') || rest.startsWith("'")) {
          sgTitle = unquote(rest);
          sgAutoSeq += 1;
          sgId = `__sg_${sgAutoSeq}`;
        } else {
          sgId = rest;
          sgTitle = rest;
        }
        const parentId = sgStack.at(-1);
        if (!subgraphs.has(sgId)) {
          subgraphs.set(sgId, { id: sgId, title: sgTitle, ...(parentId ? { parentId } : {}) });
        }
        sgStack.push(sgId);
        continue;
      }

      if (/^end$/i.test(stmt)) {
        if (sgStack.length === 0) return { ok: false, reason: 'Unexpected end without matching subgraph' };
        sgStack.pop();
        continue;
      }

      // Parse node / edge chain (supports `&` node groups and chained edges)
      const parseGroup = (pos: number): { ids: string[]; nextIdx: number } | null => {
        const first = parseFlowchartNodeToken(stmt, pos);
        if (!first) return null;
        const ids = [ensureNode(first)];
        let cursor = first.nextIdx;
        while (true) {
          const amp = /^\s*&\s*/.exec(stmt.slice(cursor));
          if (!amp) break;
          cursor += amp[0].length;
          const nextTok = parseFlowchartNodeToken(stmt, cursor);
          if (!nextTok) return null;
          ids.push(ensureNode(nextTok));
          cursor = nextTok.nextIdx;
        }
        return { ids, nextIdx: cursor };
      };

      const head = parseGroup(0);
      if (!head) return { ok: false, reason: `Malformed flowchart statement: ${stmt.slice(0, 60)}` };
      let leftIds = head.ids;
      let cursor = head.nextIdx;

      while (cursor < stmt.length) {
        const rest = stmt.slice(cursor).trim();
        if (!rest) break;
        const edge = parseFlowchartEdgeOp(stmt, cursor);
        if (!edge) return { ok: false, reason: `Invalid edge syntax near: ${rest.slice(0, 40)}` };
        cursor = edge.nextIdx;
        const right = parseGroup(cursor);
        if (!right) return { ok: false, reason: `Missing target node after edge in: ${stmt.slice(0, 60)}` };
        for (const u of leftIds) {
          for (const v of right.ids) {
            edges.push({
              from: u,
              to: v,
              label: edge.label,
              style: edge.style,
              startArrow: edge.startArrow,
              endArrow: edge.endArrow,
            });
          }
        }
        leftIds = right.ids;
        cursor = right.nextIdx;
      }
    }
  }

  if (sgStack.length > 0) return { ok: false, reason: 'Unclosed subgraph block' };
  for (const [nodeId, safeCls] of pendingClasses) {
    const node = nodesMap.get(nodeId);
    if (node) node.cssClass = safeCls;
  }
  return layoutAndRenderGraph('flowchart', nodesMap, edges, subgraphs, direction);
}

// ============================================================================
// 2. Sequence Diagram Parser & Renderer
// ============================================================================

interface SeqParticipant {
  id: string;
  label: string;
  isActor: boolean;
}

type SeqRow =
  | { kind: 'msg'; from: string; to: string; label: string; dashed: boolean; arrow: ArrowKind }
  | { kind: 'note'; mode: 'left' | 'right' | 'over'; targets: string[]; text: string }
  | { kind: 'frame-start'; label: string }
  | { kind: 'frame-div'; label: string }
  | { kind: 'frame-end' };

function renderSequence(lines: string[]): MermaidRenderOutcome {
  const participants = new Map<string, SeqParticipant>();
  const rows: SeqRow[] = [];
  let frameDepth = 0;

  const ensureParticipant = (rawId: string, label?: string, isActor = false): string => {
    const id = unquote(rawId.trim());
    const existing = participants.get(id);
    if (!existing) {
      participants.set(id, { id, label: label ? unquote(label) : id, isActor });
    } else {
      if (label !== undefined) existing.label = unquote(label);
      if (isActor) existing.isActor = true;
    }
    return id;
  };

  for (const rawLine of lines) {
    if (!rawLine) continue;
    for (const stmt of splitStatementsOutsideDelims(rawLine)) {
      if (/^(?:autonumber|activate\s+|deactivate\s+|title\b|link\b|links\b|properties\b)/i.test(stmt)) continue;

      const decl = /^(participant|actor)\s+(.+)$/i.exec(stmt);
      if (decl) {
        const isActor = decl[1]!.toLowerCase() === 'actor';
        const body = decl[2]!.trim();
        const asMatch = /^(.+?)\s+as\s+(.+)$/i.exec(body);
        if (asMatch) ensureParticipant(asMatch[1]!, asMatch[2]!, isActor);
        else ensureParticipant(body, undefined, isActor);
        continue;
      }

      const frameOpen = /^(alt|opt|loop|par|critical|break|rect)\b(.*)$/i.exec(stmt);
      if (frameOpen) {
        frameDepth += 1;
        const kw = frameOpen[1]!.toLowerCase();
        const rest = kw === 'rect' ? '' : frameOpen[2]!.trim();
        rows.push({ kind: 'frame-start', label: rest ? `${kw} [${rest}]` : kw });
        continue;
      }

      const frameDiv = /^(else|and|option)\b(.*)$/i.exec(stmt);
      if (frameDiv) {
        if (frameDepth === 0) return { ok: false, reason: `Unexpected ${frameDiv[1]} outside block` };
        const rest = frameDiv[2]!.trim();
        rows.push({ kind: 'frame-div', label: rest ? `${frameDiv[1]!.toLowerCase()} [${rest}]` : frameDiv[1]!.toLowerCase() });
        continue;
      }

      if (/^end$/i.test(stmt)) {
        if (frameDepth === 0) return { ok: false, reason: 'Unexpected end in sequenceDiagram' };
        frameDepth -= 1;
        rows.push({ kind: 'frame-end' });
        continue;
      }

      const noteMatch = /^note\s+(left of|right of|over)\s+([^:]+)\s*:\s*(.*)$/i.exec(stmt);
      if (noteMatch) {
        const dirRaw = noteMatch[1]!.toLowerCase();
        const mode = dirRaw.startsWith('left') ? 'left' : dirRaw.startsWith('right') ? 'right' : 'over';
        const targets = noteMatch[2]!.split(',').map((t) => ensureParticipant(t));
        rows.push({ kind: 'note', mode, targets, text: noteMatch[3]!.trim() });
        continue;
      }

      const msgMatch = /^(.+?)\s*(-->>|->>|--x|-x|--\)|-\)|-->|->)([+-]?)\s*([^:]+?)\s*:\s*(.*)$/.exec(stmt);
      if (msgMatch) {
        const from = ensureParticipant(msgMatch[1]!);
        const op = msgMatch[2]!;
        const to = ensureParticipant(msgMatch[4]!);
        const label = msgMatch[5]!.trim();
        const dashed = op.startsWith('--');
        const arrow: ArrowKind = op.endsWith('x') ? 'cross' : op.endsWith('>>') ? 'fill' : 'open';
        rows.push({ kind: 'msg', from, to, label, dashed, arrow });
        continue;
      }

      return { ok: false, reason: `Malformed sequenceDiagram statement: ${stmt.slice(0, 60)}` };
    }
  }

  if (frameDepth !== 0) return { ok: false, reason: 'Unclosed structural block in sequenceDiagram' };
  if (participants.size === 0) return { ok: false, reason: 'No participants in sequenceDiagram' };
  if (participants.size > MAX_NODES) return { ok: false, reason: `Too many participants (${participants.size} > ${MAX_NODES})` };
  if (rows.length > MAX_EDGES) return { ok: false, reason: `Too many sequence rows (${rows.length} > ${MAX_EDGES})` };

  const pList = Array.from(participants.values());
  const pIndex = new Map<string, number>();
  pList.forEach((p, idx) => pIndex.set(p.id, idx));

  const pBoxSizes = pList.map((p) => {
    const m = measureMultilineText(p.label, 13);
    const w = Math.max(96, Math.ceil(m.width + 28));
    const h = p.isActor ? Math.max(46, Math.ceil(m.height + 24)) : Math.max(36, Math.ceil(m.height + 16));
    return { w, h, lines: m.lines };
  });

  // Compute column center spacing ensuring adjacent headers + message labels fit cleanly
  const colGaps = Array.from({ length: Math.max(0, pList.length - 1) }, (_, idx) => {
    return (pBoxSizes[idx]!.w + pBoxSizes[idx + 1]!.w) / 2 + 34;
  });
  for (const row of rows) {
    if (row.kind !== 'msg') continue;
    const i1 = pIndex.get(row.from)!;
    const i2 = pIndex.get(row.to)!;
    if (i1 === i2) continue;
    const left = Math.min(i1, i2);
    const right = Math.max(i1, i2);
    const needed = measureLineWidth(row.label, 11.5) + 42;
    let current = 0;
    for (let k = left; k < right; k += 1) current += colGaps[k]!;
    if (needed > current) {
      const extraPerSpan = (needed - current) / (right - left);
      for (let k = left; k < right; k += 1) colGaps[k]! += extraPerSpan;
    }
  }

  const colCenters: number[] = [];
  let curX = pBoxSizes[0]!.w / 2;
  for (let idx = 0; idx < pList.length; idx += 1) {
    colCenters.push(curX);
    if (idx < colGaps.length) curX += colGaps[idx]!;
  }

  const headerH = Math.max(...pBoxSizes.map((s) => s.h));
  const topHeaderY = 20;
  let curY = topHeaderY + headerH + 26;

  interface FrameRender {
    label: string;
    topY: number;
    bottomY: number;
    depth: number;
    dividers: Array<{ y: number; label: string }>;
  }
  const activeFrames: FrameRender[] = [];
  const completedFrames: FrameRender[] = [];
  const rowPrimitives: string[] = [];
  let maxExtraRight = colCenters[colCenters.length - 1]! + pBoxSizes[pBoxSizes.length - 1]!.w / 2;
  let minExtraLeft = 0;

  for (const row of rows) {
    if (row.kind === 'frame-start') {
      const f: FrameRender = {
        label: row.label,
        topY: curY,
        bottomY: curY + 30,
        depth: activeFrames.length,
        dividers: [],
      };
      activeFrames.push(f);
      curY += 32;
      continue;
    }
    if (row.kind === 'frame-div') {
      const top = activeFrames.at(-1);
      if (top) top.dividers.push({ y: curY, label: row.label });
      curY += 28;
      continue;
    }
    if (row.kind === 'frame-end') {
      const popped = activeFrames.pop();
      if (popped) {
        popped.bottomY = curY + 6;
        completedFrames.push(popped);
      }
      curY += 18;
      continue;
    }
    if (row.kind === 'note') {
      const nm = measureMultilineText(row.text, 11.5);
      const nw = Math.max(76, Math.ceil(nm.width + 20));
      const nh = Math.max(28, Math.ceil(nm.height + 12));
      let nx = 0;
      if (row.mode === 'left') {
        const cx = colCenters[pIndex.get(row.targets[0]!)!]!;
        nx = cx - nw - 12;
      } else if (row.mode === 'right') {
        const cx = colCenters[pIndex.get(row.targets[0]!)!]!;
        nx = cx + 12;
      } else {
        const xs = row.targets.map((id) => colCenters[pIndex.get(id)!]!);
        const midX = (Math.min(...xs) + Math.max(...xs)) / 2;
        nx = midX - nw / 2;
      }
      minExtraLeft = Math.min(minExtraLeft, nx);
      maxExtraRight = Math.max(maxExtraRight, nx + nw);
      rowPrimitives.push(
        `<rect class="mmd-note" x="${n(nx)}" y="${n(curY)}" width="${n(nw)}" height="${n(nh)}" rx="4" ry="4" />${renderMultilineText(nm.lines, nx + nw / 2, curY + nh / 2, 11.5, 'mmd-edge-label')}`,
      );
      curY += nh + 16;
      continue;
    }

    // Message row
    const x1 = colCenters[pIndex.get(row.from)!]!;
    const x2 = colCenters[pIndex.get(row.to)!]!;
    const cls = `mmd-edge${row.dashed ? ' mmd-edge-dotted' : ''}`;
    if (row.from === row.to) {
      const loopW = 36;
      const loopH = 22;
      const yTop = curY + 12;
      const yBot = yTop + loopH;
      const pathD = `M ${n(x1)} ${n(yTop)} L ${n(x1 + loopW)} ${n(yTop)} L ${n(x1 + loopW)} ${n(yBot)} L ${n(x1)} ${n(yBot)}`;
      rowPrimitives.push(`<path class="${cls}" d="${pathD}" />${renderArrowhead({ x: x1, y: yBot }, { x: x1 + loopW, y: yBot }, row.arrow)}`);
      if (row.label) {
        const lm = measureMultilineText(row.label, 11.5);
        const lx = x1 + loopW + 8;
        maxExtraRight = Math.max(maxExtraRight, lx + lm.width + 8);
        rowPrimitives.push(renderMultilineText(lm.lines, lx, (yTop + yBot) / 2, 11.5, 'mmd-edge-label', 'start'));
      }
      maxExtraRight = Math.max(maxExtraRight, x1 + loopW + 10);
      curY += loopH + 28;
    } else {
      const yLine = curY + 20;
      rowPrimitives.push(
        `<line class="${cls}" x1="${n(x1)}" y1="${n(yLine)}" x2="${n(x2)}" y2="${n(yLine)}" />${renderArrowhead({ x: x2, y: yLine }, { x: x1, y: yLine }, row.arrow)}`,
      );
      if (row.label) {
        const lm = measureMultilineText(row.label, 11.5);
        const lw = Math.ceil(lm.width + 10);
        const lh = Math.ceil(lm.height + 4);
        const mx = (x1 + x2) / 2;
        const ly = yLine - lh / 2 - 11;
        rowPrimitives.push(
          `<rect class="mmd-edge-label-bg" x="${n(mx - lw / 2)}" y="${n(ly)}" width="${n(lw)}" height="${n(lh)}" rx="3" ry="3" />${renderMultilineText(lm.lines, mx, ly + lh / 2, 11.5, 'mmd-edge-label')}`,
        );
      }
      curY += 42;
    }
  }

  const bottomHeaderY = curY + 8;
  const totalH = bottomHeaderY + headerH + 20;
  const frameLeftBase = Math.min(0, minExtraLeft);
  const shiftX = 24 - frameLeftBase;
  const svgW = Math.max(180, Math.ceil(maxExtraRight - frameLeftBase + 48));

  const frameSvgs = completedFrames
    .sort((a, b) => a.depth - b.depth)
    .map((f) => {
      const pad = 12 + f.depth * 6;
      const fx = Math.max(-14, colCenters[0]! - pBoxSizes[0]!.w / 2 - pad);
      const fr = maxExtraRight + pad - 6;
      const fw = Math.max(80, fr - fx);
      const fh = Math.max(36, f.bottomY - f.topY);
      const tabW = Math.min(fw, Math.max(54, measureLineWidth(f.label, 11) + 18));
      const parts = [
        `<rect class="mmd-frame" x="${n(fx)}" y="${n(f.topY)}" width="${n(fw)}" height="${n(fh)}" rx="4" ry="4" />`,
        `<rect class="mmd-frame-tab" x="${n(fx)}" y="${n(f.topY)}" width="${n(tabW)}" height="20" rx="3" ry="3" />`,
        `<text class="mmd-frame-label" x="${n(fx + 8)}" y="${n(f.topY + 10)}" text-anchor="start" dominant-baseline="central">${escapeHtml(f.label)}</text>`,
      ];
      for (const d of f.dividers) {
        parts.push(`<line class="mmd-lifeline" x1="${n(fx)}" y1="${n(d.y)}" x2="${n(fx + fw)}" y2="${n(d.y)}" />`);
        parts.push(`<text class="mmd-frame-label" x="${n(fx + 8)}" y="${n(d.y + 11)}" text-anchor="start" dominant-baseline="central">${escapeHtml(d.label)}</text>`);
      }
      return parts.join('');
    })
    .join('');

  const lifelineSvgs = colCenters
    .map((cx) => `<line class="mmd-lifeline" x1="${n(cx)}" y1="${n(topHeaderY + headerH)}" x2="${n(cx)}" y2="${n(bottomHeaderY)}" />`)
    .join('');

  const drawParticipantBox = (idx: number, y: number): string => {
    const p = pList[idx]!;
    const sz = pBoxSizes[idx]!;
    const cx = colCenters[idx]!;
    const bx = cx - sz.w / 2;
    if (p.isActor) {
      return `<rect class="mmd-node" x="${n(bx)}" y="${n(y)}" width="${n(sz.w)}" height="${n(headerH)}" rx="${n(headerH / 2)}" ry="${n(headerH / 2)}" />${renderMultilineText(sz.lines, cx, y + headerH / 2, 13, 'mmd-node-label')}`;
    }
    return `<rect class="mmd-node" x="${n(bx)}" y="${n(y)}" width="${n(sz.w)}" height="${n(headerH)}" rx="4" ry="4" />${renderMultilineText(sz.lines, cx, y + headerH / 2, 13, 'mmd-node-label')}`;
  };

  const boxesSvg = pList.map((_, idx) => drawParticipantBox(idx, topHeaderY) + drawParticipantBox(idx, bottomHeaderY)).join('');
  const svg = `<svg class="mmd-svg mmd-sequence" viewBox="0 0 ${svgW} ${Math.ceil(totalH)}" width="${svgW}" height="${Math.ceil(totalH)}" role="img" xmlns="http://www.w3.org/2000/svg"><g transform="translate(${n(shiftX)},0)">${lifelineSvgs}${frameSvgs}${rowPrimitives.join('')}${boxesSvg}</g></svg>`;
  return { ok: true, kind: 'sequence', svg };
}

// ============================================================================
// 3. State Diagram Parser & Renderer
// ============================================================================

function parseStateDiagram(lines: string[]): MermaidRenderOutcome {
  let direction: Direction = 'TD';
  const nodesMap = new Map<string, GraphNode>();
  const edges: GraphEdge[] = [];
  const subgraphs = new Map<string, GraphSubgraph>();
  const sgStack: string[] = [];
  let inNoteBlock = false;

  const scopeKey = (): string => sgStack.at(-1) ?? '__root__';

  const ensureState = (rawId: string, role?: 'start' | 'end'): string => {
    const trimmed = rawId.trim();
    if (trimmed === '[*]') {
      const id = `__${role ?? 'start'}_${scopeKey()}`;
      if (!nodesMap.has(id)) {
        nodesMap.set(id, {
          id,
          label: '',
          shape: role === 'end' ? 'state-end' : 'state-start',
          ...(sgStack.at(-1) ? { subgraphId: sgStack.at(-1)! } : {}),
        });
      }
      return id;
    }
    const existing = nodesMap.get(trimmed);
    const activeSg = sgStack.at(-1);
    if (!existing) {
      nodesMap.set(trimmed, {
        id: trimmed,
        label: trimmed,
        shape: 'rounded',
        ...(activeSg ? { subgraphId: activeSg } : {}),
      });
    } else if (!existing.subgraphId && activeSg) {
      existing.subgraphId = activeSg;
    }
    return trimmed;
  };

  for (const rawLine of lines) {
    if (!rawLine) continue;
    if (inNoteBlock) {
      if (/^end\s+note$/i.test(rawLine)) inNoteBlock = false;
      continue;
    }
    if (/^note\s+(?:left|right)\s+of\b/i.test(rawLine)) {
      if (!rawLine.includes(':')) inNoteBlock = true;
      continue;
    }
    if (/^(?:classDef|class|style|title|--)\b/i.test(rawLine)) continue;

    for (const stmt of splitStatementsOutsideDelims(rawLine)) {
      const dirMatch = /^direction\s+([A-Za-z]{2})$/i.exec(stmt);
      if (dirMatch) {
        const up = dirMatch[1]!.toUpperCase();
        if (!VALID_DIRECTIONS.has(up)) return { ok: false, reason: `Invalid state direction: ${up}` };
        if (sgStack.length === 0) direction = normalizeDirection(up);
        continue;
      }

      if (stmt === '}') {
        if (sgStack.length === 0) return { ok: false, reason: 'Unexpected } in stateDiagram' };
        sgStack.pop();
        continue;
      }

      const compOpen = /^state\s+(?:"([^"]+)"\s+as\s+)?([A-Za-z0-9_.-]+)\s*\{$/i.exec(stmt);
      if (compOpen) {
        const sgId = compOpen[2]!;
        const title = compOpen[1] ?? sgId;
        const parentId = sgStack.at(-1);
        subgraphs.set(sgId, { id: sgId, title, ...(parentId ? { parentId } : {}) });
        sgStack.push(sgId);
        continue;
      }

      const aliasState = /^state\s+"([^"]+)"\s+as\s+([A-Za-z0-9_.-]+)$/i.exec(stmt);
      if (aliasState) {
        const id = ensureState(aliasState[2]!);
        nodesMap.get(id)!.label = aliasState[1]!;
        continue;
      }

      const stereoState = /^state\s+([A-Za-z0-9_.-]+)\s+<<(fork|join|choice)>>$/i.exec(stmt);
      if (stereoState) {
        const id = ensureState(stereoState[1]!);
        const kind = stereoState[2]!.toLowerCase();
        nodesMap.get(id)!.shape = kind === 'choice' ? 'diamond' : 'rect';
        continue;
      }

      const trans = /^(\[\*\]|[A-Za-z0-9_.-]+)\s*(-->|->)\s*(\[\*\]|[A-Za-z0-9_.-]+)(?:\s*:\s*(.*))?$/.exec(stmt);
      if (trans) {
        const fromId = ensureState(trans[1]!, 'start');
        const toId = ensureState(trans[3]!, 'end');
        edges.push({
          from: fromId,
          to: toId,
          label: (trans[4] ?? '').trim(),
          style: 'solid',
          startArrow: 'none',
          endArrow: 'fill',
        });
        continue;
      }

      const descMatch = /^([A-Za-z0-9_.-]+)\s*:\s*(.+)$/.exec(stmt);
      if (descMatch) {
        const id = ensureState(descMatch[1]!);
        const node = nodesMap.get(id)!;
        const desc = descMatch[2]!.trim();
        node.label = node.label === id ? `${id}\n${desc}` : `${node.label}\n${desc}`;
        continue;
      }

      const plainState = /^state\s+([A-Za-z0-9_.-]+)$/i.exec(stmt);
      if (plainState) {
        ensureState(plainState[1]!);
        continue;
      }

      return { ok: false, reason: `Malformed stateDiagram statement: ${stmt.slice(0, 60)}` };
    }
  }

  if (sgStack.length > 0) return { ok: false, reason: 'Unclosed composite state block' };
  return layoutAndRenderGraph('state', nodesMap, edges, subgraphs, direction);
}

// ============================================================================
// 4. Class Diagram Parser & Renderer
// ============================================================================

function parseClassDiagram(lines: string[]): MermaidRenderOutcome {
  let direction: Direction = 'TD';
  const nodesMap = new Map<string, GraphNode>();
  const edges: GraphEdge[] = [];
  const subgraphs = new Map<string, GraphSubgraph>();
  let openClassId: string | null = null;

  const normalizeGeneric = (s: string): string => s.replace(/~([^~]+)~/g, '<$1>');

  const ensureClass = (rawId: string, label?: string): GraphNode => {
    const id = rawId.trim();
    let node = nodesMap.get(id);
    if (!node) {
      node = { id, label: normalizeGeneric(label ?? id), shape: 'uml', members: [] };
      nodesMap.set(id, node);
    } else if (label !== undefined) {
      node.label = normalizeGeneric(label);
    }
    return node;
  };

  for (const rawLine of lines) {
    if (!rawLine) continue;
    if (openClassId !== null) {
      if (rawLine === '}') {
        openClassId = null;
        continue;
      }
      const cls = nodesMap.get(openClassId)!;
      const stereo = /^<<([^>]+)>>$/.exec(rawLine);
      if (stereo) {
        cls.stereotype = `<<${stereo[1]!.trim()}>>`;
      } else {
        cls.members!.push(normalizeGeneric(rawLine));
      }
      continue;
    }

    if (/^(?:title|note|namespace)\b/i.test(rawLine)) continue;

    for (const stmt of splitStatementsOutsideDelims(rawLine)) {
      const dirMatch = /^direction\s+([A-Za-z]{2})$/i.exec(stmt);
      if (dirMatch) {
        const up = dirMatch[1]!.toUpperCase();
        if (!VALID_DIRECTIONS.has(up)) return { ok: false, reason: `Invalid class direction: ${up}` };
        direction = normalizeDirection(up);
        continue;
      }

      const blockOpen = /^class\s+([A-Za-z0-9_~.-]+)(?:\["([^"]+)"\])?\s*\{$/i.exec(stmt);
      if (blockOpen) {
        const cls = ensureClass(blockOpen[1]!, blockOpen[2]);
        openClassId = cls.id;
        continue;
      }

      const inlineBlock = /^class\s+([A-Za-z0-9_~.-]+)(?:\["([^"]+)"\])?\s*\{\s*\}$/i.exec(stmt);
      if (inlineBlock) {
        ensureClass(inlineBlock[1]!, inlineBlock[2]);
        continue;
      }

      const singleClass = /^class\s+([A-Za-z0-9_~.-]+)(?:\["([^"]+)"\])?$/i.exec(stmt);
      if (singleClass) {
        ensureClass(singleClass[1]!, singleClass[2]);
        continue;
      }

      const relMatch =
        /^([A-Za-z0-9_~.-]+)(?:\s+"([^"]*)")?\s*(<\|\.\.|\.\.\|>|<\|--|--\|>|\*--|--\*|o--|--o|<-->|-->|<--|\.\.>|\<\.\.|--|\.\.)\s*(?:"([^"]*)"\s+)?([A-Za-z0-9_~.-]+)(?:\s*:\s*(.*))?$/.exec(
          stmt,
        );
      if (relMatch) {
        const leftId = ensureClass(relMatch[1]!).id;
        const leftCard = relMatch[2];
        const op = relMatch[3]!;
        const rightCard = relMatch[4];
        const rightId = ensureClass(relMatch[5]!).id;
        const rawLbl = (relMatch[6] ?? '').trim();
        const cardPrefix = [leftCard, rightCard].filter(Boolean).join(' .. ');
        const label = cardPrefix && rawLbl ? `${cardPrefix} ${rawLbl}` : rawLbl || cardPrefix;
        const dashed = op.includes('..');

        let startArrow: ArrowKind = 'none';
        let endArrow: ArrowKind = 'none';
        let layoutReverse = false;
        if (op === '<|--' || op === '<|..') startArrow = 'hollow-triangle';
        else if (op === '--|>' || op === '..|>') {
          endArrow = 'hollow-triangle';
          layoutReverse = true;
        } else if (op === '*--') startArrow = 'fill-diamond';
        else if (op === '--*') endArrow = 'fill-diamond';
        else if (op === 'o--') startArrow = 'hollow-diamond';
        else if (op === '--o') endArrow = 'hollow-diamond';
        else if (op === '<-->') {
          startArrow = 'open';
          endArrow = 'open';
        } else if (op === '-->' || op === '..>') endArrow = 'open';
        else if (op === '<--' || op === '<..') {
          startArrow = 'open';
          layoutReverse = true;
        }

        edges.push({
          from: leftId,
          to: rightId,
          label: normalizeGeneric(label),
          style: dashed ? 'dotted' : 'solid',
          startArrow,
          endArrow,
          layoutReverse,
        });
        continue;
      }

      const memberMatch = /^([A-Za-z0-9_~.-]+)\s*:\s*(.+)$/.exec(stmt);
      if (memberMatch) {
        const cls = ensureClass(memberMatch[1]!);
        const body = memberMatch[2]!.trim();
        const stereo = /^<<([^>]+)>>$/.exec(body);
        if (stereo) cls.stereotype = `<<${stereo[1]!.trim()}>>`;
        else cls.members!.push(normalizeGeneric(body));
        continue;
      }

      return { ok: false, reason: `Malformed classDiagram statement: ${stmt.slice(0, 60)}` };
    }
  }

  if (openClassId !== null) return { ok: false, reason: `Unclosed class block: ${openClassId}` };
  return layoutAndRenderGraph('class', nodesMap, edges, subgraphs, direction);
}

// ============================================================================
// 5. ER Diagram Parser & Renderer
// ============================================================================

function mapErCardinality(token: string): ArrowKind {
  const hasMany = token.includes('{') || token.includes('}') || token.includes('+') || token.includes('*');
  const hasZero = token.includes('o') || token.includes('0');
  if (hasMany) return hasZero ? 'er-zero-many' : 'er-many';
  return hasZero ? 'er-zero-one' : 'er-one';
}

function parseErDiagram(lines: string[]): MermaidRenderOutcome {
  let direction: Direction = 'TD';
  const nodesMap = new Map<string, GraphNode>();
  const edges: GraphEdge[] = [];
  const subgraphs = new Map<string, GraphSubgraph>();
  let openEntityId: string | null = null;

  const ensureEntity = (rawId: string): GraphNode => {
    const id = unquote(rawId.trim());
    let node = nodesMap.get(id);
    if (!node) {
      node = { id, label: id, shape: 'uml', members: [] };
      nodesMap.set(id, node);
    }
    return node;
  };

  for (const rawLine of lines) {
    if (!rawLine) continue;
    if (openEntityId !== null) {
      if (rawLine === '}') {
        openEntityId = null;
        continue;
      }
      nodesMap.get(openEntityId)!.members!.push(rawLine.replace(/\s+/g, ' '));
      continue;
    }

    if (/^title\b/i.test(rawLine)) continue;

    for (const stmt of splitStatementsOutsideDelims(rawLine)) {
      const dirMatch = /^direction\s+([A-Za-z]{2})$/i.exec(stmt);
      if (dirMatch) {
        const up = dirMatch[1]!.toUpperCase();
        if (!VALID_DIRECTIONS.has(up)) return { ok: false, reason: `Invalid erDiagram direction: ${up}` };
        direction = normalizeDirection(up);
        continue;
      }

      const blockOpen = /^([A-Za-z0-9_-]+|"[^"]+")\s*\{$/.exec(stmt);
      if (blockOpen) {
        const ent = ensureEntity(blockOpen[1]!);
        openEntityId = ent.id;
        continue;
      }

      const emptyBlock = /^([A-Za-z0-9_-]+|"[^"]+")\s*\{\s*\}$/.exec(stmt);
      if (emptyBlock) {
        ensureEntity(emptyBlock[1]!);
        continue;
      }

      const relMatch =
        /^([A-Za-z0-9_-]+|"[^"]+")\s+([|o{}1+0*]{1,3})(--|\.\.)([|o{}1+0*]{1,3})\s+([A-Za-z0-9_-]+|"[^"]+")(?:\s*:\s*(.*))?$/.exec(
          stmt,
        );
      if (relMatch) {
        const leftId = ensureEntity(relMatch[1]!).id;
        const leftCard = relMatch[2]!;
        const conn = relMatch[3]!;
        const rightCard = relMatch[4]!;
        const rightId = ensureEntity(relMatch[5]!).id;
        const label = unquote((relMatch[6] ?? '').trim());
        edges.push({
          from: leftId,
          to: rightId,
          label,
          style: conn === '..' ? 'dotted' : 'solid',
          startArrow: mapErCardinality(leftCard),
          endArrow: mapErCardinality(rightCard),
        });
        continue;
      }

      const standalone = /^([A-Za-z0-9_-]+|"[^"]+")$/.exec(stmt);
      if (standalone) {
        ensureEntity(standalone[1]!);
        continue;
      }

      return { ok: false, reason: `Malformed erDiagram statement: ${stmt.slice(0, 60)}` };
    }
  }

  if (openEntityId !== null) return { ok: false, reason: `Unclosed entity block: ${openEntityId}` };
  return layoutAndRenderGraph('er', nodesMap, edges, subgraphs, direction);
}

// ============================================================================
// Public Entry Point
// ============================================================================

/** Pure TypeScript zero-dependency Mermaid-to-SVG renderer supporting 5 core diagram families. */
export function renderMermaidSvg(source: string): MermaidRenderOutcome {
  try {
    if (typeof source !== 'string') return { ok: false, reason: 'Mermaid source must be a string' };
    if (source.length > MAX_SOURCE_CHARS) {
      return { ok: false, reason: `Mermaid source exceeds ${MAX_SOURCE_CHARS} characters` };
    }
    const lines = preprocessLines(source);
    const headerIdx = lines.findIndex((l) => l.length > 0);
    if (headerIdx < 0) return { ok: false, reason: 'Empty mermaid source' };

    const header = lines[headerIdx]!;
    const body = lines.slice(headerIdx + 1);

    for (const entry of SUPPORTED_HEADERS) {
      const m = entry.re.exec(header);
      if (!m) continue;
      if (entry.kind === 'flowchart') return parseFlowchart(body, m[1]);
      if (entry.kind === 'sequence') return renderSequence(body);
      if (entry.kind === 'state') return parseStateDiagram(body);
      if (entry.kind === 'class') return parseClassDiagram(body);
      return parseErDiagram(body);
    }

    return { ok: false, reason: `Unsupported Mermaid diagram type: ${header.slice(0, 40)}` };
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : 'Mermaid rendering failed' };
  }
}
