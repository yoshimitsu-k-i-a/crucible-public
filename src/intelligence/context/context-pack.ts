import {
  isTestFilePath,
  planSpecContext,
  type CodeIndexSummary,
  type CodeQueryPlan,
  type CodeSlice,
  type PlannedDepSignatureEntry,
  type PlannedFileEntry,
  type SliceStrategy,
} from '../indexing/code-index-slicer.js';
import type { ContextPackConfig, ContextPackTelemetryEntry, TaskComplexity } from '../../types.js';
import { Worker } from 'node:worker_threads';

export const DEFAULT_CONTEXT_PACK_BUDGET_TOKENS = 1_000_000;
export const DEFAULT_CONTEXT_PACK_MAX_PROMPT_TOKENS = 1_000_000;
export const DEFAULT_CONTEXT_PACK_COMPLEX_BUDGET_TOKENS = 1_000_000;
export const DEFAULT_CONTEXT_PACK_COMPLEX_MAX_PROMPT_TOKENS = 1_000_000;
export const DEFAULT_CONTEXT_PACK_MAX_DEP_SIG_TOKENS = 100_000;

/** Resolves Context Pack slicer and prompt token budgets, scaling defaults for `complex` tasks. */
export function resolveContextPackLimits(
  config?: ContextPackConfig,
  complexity?: TaskComplexity,
): { budgetTokens: number; maxPromptTokens: number } {
  const isComplex = complexity === 'complex';
  const defaultBudget = isComplex ? DEFAULT_CONTEXT_PACK_COMPLEX_BUDGET_TOKENS : DEFAULT_CONTEXT_PACK_BUDGET_TOKENS;
  const defaultMaxPrompt = isComplex ? DEFAULT_CONTEXT_PACK_COMPLEX_MAX_PROMPT_TOKENS : DEFAULT_CONTEXT_PACK_MAX_PROMPT_TOKENS;
  const explicitBudget = (isComplex ? config?.complexBudgetTokens : undefined) ?? config?.budgetTokens;
  const explicitMaxPrompt = (isComplex ? config?.complexMaxPromptTokens : undefined) ?? config?.maxPromptTokens;
  const maxPromptTokens = explicitMaxPrompt ?? defaultMaxPrompt;
  const budgetTokens = explicitBudget
    ?? (explicitMaxPrompt !== undefined ? Math.min(defaultBudget, Math.ceil(maxPromptTokens * 1.15)) : defaultBudget);
  return { budgetTokens, maxPromptTokens };
}

export interface ContextPackSummary extends Pick<ContextPackTelemetryEntry, 'focusOutcome'> {
  focusApplied?: boolean;
  ordinaryPromptTokens?: number;
  enabled: boolean;
  mode: 'sliced' | 'index-only' | 'skipped' | 'error';
  specificity?: CodeQueryPlan['specificity'];
  indexedFiles: number;
  includedFiles: number;
  omittedFiles: number;
  includedSlices: number;
  omittedSlices: number;
  candidatesCount: number;
  promptTokens: number;
  fullScanTokens: number;
  compressionRatio: number;
  truncated: boolean;
  durationMs: number;
  depSignaturesEnabled?: boolean;
  depSignatureFiles?: number;
  depSignatureSymbols?: number;
  depSignatureTokens?: number;
  skipReason?: string;
  reinjectedReason?: 'contract-changed';
  errorMessage?: string;
}

export interface ForgeContextPackResult {
  markdown: string;
  summary: ContextPackSummary;
  plan?: CodeQueryPlan;
  index?: CodeIndexSummary;
}

export interface RenderedContextPack {
  markdown: string;
  includedFiles: number;
  omittedFiles: number;
  includedSlices: number;
  omittedSlices: number;
  promptTokens: number;
  truncated: boolean;
  depSignatureFiles?: number;
  depSignatureSymbols?: number;
  depSignatureTokens?: number;
}

const SLICE_KEEP_RANK: Record<SliceStrategy, number> = {
  'symbol-exact': 5,
  'full-small-file': 4,
  'identifier-window': 3,
  'concept-slice': 2,
  'fts-fallback': 1,
  'enclosing-header': 0,
};
const TRUNCATE_MARKER = '... (truncated to fit prompt budget)';

const estimatePromptTokens = (text: string): number => (text ? Math.ceil(text.length / 3.8) : 0);

function chooseSafeFence(text: string): string {
  if (!text.includes('```')) return '```';
  let maxTilde = 3;
  for (const m of text.matchAll(/~{3,}/g)) {
    if (m[0].length > maxTilde) maxTilde = m[0].length;
  }
  return '~'.repeat(maxTilde + 1);
}

function buildHeaderLines(index: CodeIndexSummary, plan: CodeQueryPlan): string[] {
  return [
    '## Auto Context Pack (Tier 0/1)',
    '> Prefer the pre-sliced line-numbered excerpts below before issuing redundant full-file reads; open extra ranges only if omitted or needed.',
    `- **Mode:** \`${plan.mode}\` | **Specificity:** \`${plan.specificity}\` | **Indexed:** ${index.indexedFiles} file(s), ${index.indexedSymbols} symbol(s)`,
    `- **Targets:** resolved=${plan.resolvedTargets.length}, tests=${plan.discoveredTests.length}, forbidden=${plan.excludedForbidden.length}, unresolved=${plan.unresolvedTargets.length} | **Est. Tokens:** slice=${plan.budget.sliceTokens} vs full-scan=${plan.budget.fullScanTokens}`,
  ];
}

interface MutableFileEntry {
  path: string;
  language: PlannedFileEntry['language'];
  lineCount: number;
  role: PlannedFileEntry['role'];
  slices: CodeSlice[];
  originalSliceCount: number;
}

function formatRangeSummary(slices: readonly CodeSlice[]): string {
  return slices.map((s) => `L${s.startLine}-L${s.endLine}(${s.strategy})`).join(', ');
}

interface SelectedDepSignatureSection {
  lines: string[];
  files: number;
  symbols: number;
  tokens: number;
}

function selectDepSignatures(
  depEntries: readonly PlannedDepSignatureEntry[],
  maxDepTokens: number,
): SelectedDepSignatureSection {
  if (maxDepTokens <= 0 || depEntries.length === 0) {
    return { lines: [], files: 0, symbols: 0, tokens: 0 };
  }
  const entries = [...depEntries]
    .map((e) => ({
      ...e,
      signatures: [...e.signatures].sort((a, b) => a.startLine - b.startLine),
    }))
    .sort((a, b) => a.path.localeCompare(b.path));
  const picked: boolean[][] = entries.map((e) => e.signatures.map(() => false));

  const renderPicked = (): SelectedDepSignatureSection => {
    const lines: string[] = ['', '### Tier 0.5: 1-Hop Dependency Signatures'];
    let files = 0;
    let symbols = 0;
    for (let ei = 0; ei < entries.length; ei += 1) {
      const entry = entries[ei]!;
      const chosen = entry.signatures.filter((_, si) => picked[ei]![si]);
      if (chosen.length === 0) continue;
      files += 1;
      symbols += chosen.length;
      const impBy = entry.importedBy.length > 0
        ? ` — imported by ${entry.importedBy.map((p) => `\`${p}\``).join(', ')}`
        : '';
      lines.push('', `#### [1hop-sig] \`${entry.path}\` (${entry.lineCount} lines)${impBy}`);
      const bodyText = chosen.map((s) => s.text).join('\n');
      const fence = chooseSafeFence(bodyText);
      lines.push(`${fence}${entry.language}`, bodyText, fence);
    }
    if (files === 0) return { lines: [], files: 0, symbols: 0, tokens: 0 };
    return { lines, files, symbols, tokens: estimatePromptTokens(lines.join('\n')) };
  };

  for (const wantImported of [true, false]) {
    for (let ei = 0; ei < entries.length; ei += 1) {
      const sigs = entries[ei]!.signatures;
      for (let si = 0; si < sigs.length; si += 1) {
        if (sigs[si]!.imported !== wantImported) continue;
        picked[ei]![si] = true;
        if (renderPicked().tokens > maxDepTokens) {
          picked[ei]![si] = false;
        }
      }
    }
  }

  return renderPicked();
}

function assembleSlicedMarkdown(
  headerLines: readonly string[],
  originalFiles: readonly MutableFileEntry[],
  activeFiles: readonly MutableFileEntry[],
  omittedFiles: number,
  omittedSlices: number,
  truncated: boolean,
  depSigLines: readonly string[] = [],
): string {
  const activeByPath = new Map(activeFiles.map((f) => [f.path, f]));
  const tocLines: string[] = ['', '### Tier 0: Target & Slice TOC'];
  for (const orig of originalFiles) {
    const active = activeByPath.get(orig.path);
    if (!active || active.slices.length === 0) {
      tocLines.push(`- [${orig.role}] \`${orig.path}\` (${orig.lineCount}L) — *(omitted to fit prompt budget)*`);
    } else if (active.slices.length < orig.originalSliceCount) {
      const droppedCount = orig.originalSliceCount - active.slices.length;
      tocLines.push(`- [${orig.role}] \`${orig.path}\` (${orig.lineCount}L): ${formatRangeSummary(active.slices)} *(${droppedCount} slice(s) omitted)*`);
    } else {
      tocLines.push(`- [${orig.role}] \`${orig.path}\` (${orig.lineCount}L): ${formatRangeSummary(active.slices)}`);
    }
  }

  const sliceLines: string[] = ['', '### Tier 1: Bounded Code Slices'];
  for (const f of activeFiles) {
    if (f.slices.length === 0) continue;
    sliceLines.push('', `#### [${f.role}] \`${f.path}\` (${f.lineCount} lines)`);
    for (const s of f.slices) {
      const labelPart = s.label ? ` — ${s.label}` : '';
      sliceLines.push(`- \`L${s.startLine}-L${s.endLine}\` [${s.strategy}]${labelPart}`);
      if (s.enclosingSignatures.length > 0) {
        sliceLines.push(`  - Enclosing: ${s.enclosingSignatures.join(' | ')}`);
      }
      const fence = chooseSafeFence(s.text);
      sliceLines.push(`${fence}${f.language}`, s.text, fence);
    }
  }

  const parts = [...headerLines, ...tocLines, ...depSigLines, ...sliceLines];
  if (truncated) {
    parts.push('', `> Truncated to fit prompt budget (omitted ${omittedFiles} file(s), ${omittedSlices} slice(s)).`);
  }
  return parts.join('\n');
}

function renderIndexOnly(
  headerLines: readonly string[],
  plan: CodeQueryPlan,
  maxPromptTokens: number,
): RenderedContextPack {
  if (plan.candidates.length === 0) {
    return {
      markdown: '', includedFiles: 0, omittedFiles: 0, includedSlices: 0, omittedSlices: 0, promptTokens: 0, truncated: false,
      depSignatureFiles: 0, depSignatureSymbols: 0, depSignatureTokens: 0,
    };
  }
  const formatCandidate = (c: CodeQueryPlan['candidates'][number]): string => {
    const ranges = c.snippetRanges.map((r) => `L${r.startLine}-L${r.endLine}`).join(', ') || 'none';
    const syms = c.topSymbols.slice(0, 6).join(', ') || 'none';
    return `- \`${c.path}\` (${c.language}, ${c.lineCount}L, score=${c.score}) — ranges: ${ranges} | symbols: ${syms}`;
  };
  const build = (kept: CodeQueryPlan['candidates'], omitted: number, truncated: boolean): string => {
    const lines = [
      ...headerLines,
      '',
      '### Tier 0: Candidate Index Map',
      ...kept.map(formatCandidate),
      ...(truncated ? ['', `> Truncated to fit prompt budget (omitted ${omitted} candidate file(s)).`] : []),
    ];
    return lines.join('\n');
  };

  let kept = [...plan.candidates];
  let omitted = 0;
  let truncated = false;
  let md = build(kept, omitted, truncated);
  while (estimatePromptTokens(md) > maxPromptTokens && kept.length > 1) {
    kept.pop();
    omitted += 1;
    truncated = true;
    md = build(kept, omitted, truncated);
  }
  if (estimatePromptTokens(md) > maxPromptTokens) {
    const maxChars = Math.max(0, Math.floor(maxPromptTokens * 3.8) - TRUNCATE_MARKER.length - 1);
    md = `${md.slice(0, maxChars).trimEnd()}\n${TRUNCATE_MARKER}`;
    truncated = true;
  }
  return {
    markdown: md,
    includedFiles: kept.length,
    omittedFiles: omitted,
    includedSlices: 0,
    omittedSlices: 0,
    promptTokens: estimatePromptTokens(md),
    truncated,
    depSignatureFiles: 0,
    depSignatureSymbols: 0,
    depSignatureTokens: 0,
  };
}

/** Deterministically renders a Tier 0/1 Context Pack Markdown block within `maxPromptTokens`. */
export function renderContextPackMarkdown(
  result: { index: CodeIndexSummary; plan: CodeQueryPlan },
  options: { maxPromptTokens?: number; maxDepSignatureTokens?: number } = {},
): RenderedContextPack {
  const maxPromptTokens = options.maxPromptTokens ?? DEFAULT_CONTEXT_PACK_MAX_PROMPT_TOKENS;
  const maxDepSignatureTokens = Math.max(
    0,
    options.maxDepSignatureTokens ?? Math.min(DEFAULT_CONTEXT_PACK_MAX_DEP_SIG_TOKENS, Math.floor(maxPromptTokens * 0.2)),
  );
  const { index, plan } = result;
  const headerLines = buildHeaderLines(index, plan);

  if (plan.mode === 'index-only') {
    return renderIndexOnly(headerLines, plan, maxPromptTokens);
  }
  if (plan.files.length === 0) {
    return {
      markdown: '', includedFiles: 0, omittedFiles: 0, includedSlices: 0, omittedSlices: 0, promptTokens: 0, truncated: false,
      depSignatureFiles: 0, depSignatureSymbols: 0, depSignatureTokens: 0,
    };
  }

  const getFileTier = (f: Pick<PlannedFileEntry, 'role' | 'path'>): 0 | 1 | 2 => {
    if (f.role === 'target') return isTestFilePath(f.path) ? 1 : 0;
    return 2;
  };
  const orderedFiles: MutableFileEntry[] = [...plan.files]
    .sort((a, b) => getFileTier(a) - getFileTier(b))
    .map((f) => ({
      path: f.path,
      language: f.language,
      lineCount: f.lineCount,
      role: f.role,
      slices: [...f.slices].sort((a, b) => a.startLine - b.startLine || a.endLine - b.endLine).map((s) => ({ ...s })),
      originalSliceCount: f.slices.length,
    }));

  const originalFilesSnapshot = orderedFiles.map((f) => ({ ...f, slices: f.slices }));
  const totalOriginalSlices = orderedFiles.reduce((n, f) => n + f.originalSliceCount, 0);

  const countStats = (active: readonly MutableFileEntry[]) => {
    const includedFiles = active.filter((f) => f.slices.length > 0).length;
    const includedSlices = active.reduce((n, f) => n + f.slices.length, 0);
    return {
      includedFiles,
      omittedFiles: originalFilesSnapshot.length - includedFiles,
      includedSlices,
      omittedSlices: totalOriginalSlices - includedSlices,
    };
  };

  const rawDepEntries = plan.depSignatures ?? [];
  let depSection = selectDepSignatures(rawDepEntries, maxDepSignatureTokens);

  const fullStats = countStats(originalFilesSnapshot);
  const fullMarkdown = assembleSlicedMarkdown(
    headerLines,
    originalFilesSnapshot,
    originalFilesSnapshot,
    fullStats.omittedFiles,
    fullStats.omittedSlices,
    false,
    depSection.lines,
  );
  if (estimatePromptTokens(fullMarkdown) <= maxPromptTokens) {
    return {
      markdown: fullMarkdown,
      ...fullStats,
      promptTokens: estimatePromptTokens(fullMarkdown),
      truncated: false,
      depSignatureFiles: depSection.files,
      depSignatureSymbols: depSection.symbols,
      depSignatureTokens: depSection.tokens,
    };
  }

  const baseTokensWithoutDep = estimatePromptTokens(
    assembleSlicedMarkdown(headerLines, originalFilesSnapshot, [], originalFilesSnapshot.length, totalOriginalSlices, true, []),
  );
  const availableAfterBase = Math.max(0, maxPromptTokens - baseTokensWithoutDep);
  const cappedDepBudget = Math.min(maxDepSignatureTokens, Math.floor(availableAfterBase * 0.4));
  if (depSection.tokens > cappedDepBudget) {
    depSection = selectDepSignatures(rawDepEntries, cappedDepBudget);
  }

  const workingFiles: MutableFileEntry[] = orderedFiles.map((f) => ({ ...f, slices: f.slices.map((s) => ({ ...s })) }));
  const selected: boolean[][] = workingFiles.map((f) => f.slices.map(() => false));
  const fileUsedTokens: number[] = workingFiles.map(() => 0);

  const buildActive = (): MutableFileEntry[] =>
    workingFiles
      .map((f, fi) => ({ ...f, slices: f.slices.filter((_, si) => selected[fi]![si]) }))
      .filter((f) => f.slices.length > 0);

  const renderSelection = (depLines: readonly string[] = depSection.lines): { markdown: string; stats: ReturnType<typeof countStats> } => {
    const active = buildActive();
    const stats = countStats(active);
    return {
      markdown: assembleSlicedMarkdown(headerLines, originalFilesSnapshot, active, stats.omittedFiles, stats.omittedSlices, true, depLines),
      stats,
    };
  };

  let currentTokens = estimatePromptTokens(renderSelection().markdown);

  const hasSelectedBody = (fi: number): boolean =>
    workingFiles[fi]!.slices.some((s, si) => selected[fi]![si] && SLICE_KEEP_RANK[s.strategy] > 0);

  const unselectedHeaderIndices = (fi: number): number[] =>
    workingFiles[fi]!.slices
      .map((s, si) => (SLICE_KEEP_RANK[s.strategy] === 0 && !selected[fi]![si] ? si : -1))
      .filter((si) => si >= 0);

  const trySelect = (fi: number, indices: number[], maxFileTokens?: number): boolean => {
    const prev = indices.map((si) => selected[fi]![si] ?? false);
    for (const si of indices) selected[fi]![si] = true;
    const nextTokens = estimatePromptTokens(renderSelection().markdown);
    const delta = Math.max(0, nextTokens - currentTokens);
    if (nextTokens <= maxPromptTokens && (maxFileTokens === undefined || fileUsedTokens[fi]! + delta <= maxFileTokens)) {
      currentTokens = nextTokens;
      fileUsedTokens[fi] = fileUsedTokens[fi]! + delta;
      return true;
    }
    indices.forEach((si, idx) => { selected[fi]![si] = prev[idx]!; });
    return false;
  };

  const trySelectBody = (fi: number, bodySi: number, maxFileTokens?: number): boolean => {
    if (!hasSelectedBody(fi)) {
      const headers = unselectedHeaderIndices(fi);
      if (headers.length > 0 && trySelect(fi, [...headers, bodySi], maxFileTokens)) return true;
    }
    return trySelect(fi, [bodySi], maxFileTokens);
  };

  const runRoundRobinRankPass = (tierIndices: readonly number[], maxFileTokens?: number): void => {
    for (let rank = 5; rank >= 1; rank -= 1) {
      const cursors = new Map<number, number>(tierIndices.map((fi) => [fi, 0]));
      while (true) {
        let progressed = false;
        for (const fi of tierIndices) {
          const slices = workingFiles[fi]!.slices;
          let cur = cursors.get(fi) ?? 0;
          while (cur < slices.length) {
            const idx = cur;
            cur += 1;
            const s = slices[idx]!;
            if (selected[fi]![idx] || SLICE_KEEP_RANK[s.strategy] !== rank) continue;
            if (trySelectBody(fi, idx, maxFileTokens)) {
              progressed = true;
              break;
            }
          }
          cursors.set(fi, cur);
        }
        if (!progressed) break;
      }
    }
  };

  const runTierSelection = (): void => {
    for (const tier of [0, 1, 2] as const) {
      const tierIndices = workingFiles
        .map((f, fi) => ({ f, fi }))
        .filter(({ f }) => getFileTier(f) === tier)
        .map(({ fi }) => fi);
      if (tierIndices.length === 0) continue;

      // Phase A: Fair Round-Robin Pass up to perFileCap
      const perFileCap = Math.floor(Math.max(0, maxPromptTokens - currentTokens) / tierIndices.length);
      runRoundRobinRankPass(tierIndices, perFileCap);

      // Phase B: Rescue Uncovered Files (global budget only)
      const bestBodyRank = (fi: number): number =>
        workingFiles[fi]!.slices.reduce((best, s) => Math.max(best, SLICE_KEEP_RANK[s.strategy]), 0);
      const uncovered = tierIndices
        .filter((fi) => !hasSelectedBody(fi))
        .sort((a, b) => bestBodyRank(b) - bestBodyRank(a) || a - b);
      for (const fi of uncovered) {
        const bodyOrder = workingFiles[fi]!.slices
          .map((s, si) => ({ s, si, rank: SLICE_KEEP_RANK[s.strategy] }))
          .filter((x) => x.rank > 0 && !selected[fi]![x.si])
          .sort((a, b) => b.rank - a.rank || a.s.startLine - b.s.startLine || a.si - b.si);
        for (const cand of bodyOrder) {
          if (trySelectBody(fi, cand.si)) break;
        }
      }

      // Phase C: Surplus Round-Robin Fill (global budget only)
      for (const fi of tierIndices) {
        if (!hasSelectedBody(fi)) continue;
        for (const hi of unselectedHeaderIndices(fi)) trySelect(fi, [hi]);
      }
      runRoundRobinRankPass(tierIndices);
    }
  };

  runTierSelection();

  // Never let Tier 0.5 starve Tier 1 target slices
  if (!workingFiles.some((_, fi) => hasSelectedBody(fi)) && depSection.symbols > 0) {
    depSection = { lines: [], files: 0, symbols: 0, tokens: 0 };
    for (let fi = 0; fi < selected.length; fi += 1) {
      selected[fi]!.fill(false);
      fileUsedTokens[fi] = 0;
    }
    currentTokens = estimatePromptTokens(renderSelection().markdown);
    runTierSelection();
  }

  // Phase D: Oversized Single-Slice Fallback
  const anyBodySelected = workingFiles.some((_, fi) => hasSelectedBody(fi));
  if (!anyBodySelected) {
    const targetFi = workingFiles.findIndex((f) => f.slices.length > 0);
    if (targetFi >= 0) {
      const slices = workingFiles[targetFi]!.slices;
      let bestSi = 0;
      let bestRank = -1;
      for (let si = 0; si < slices.length; si += 1) {
        const r = SLICE_KEEP_RANK[slices[si]!.strategy];
        if (r > bestRank) {
          bestRank = r;
          bestSi = si;
        }
      }
      selected[targetFi]![bestSi] = true;
      const targetSlice = slices[bestSi]!;
      const initial = renderSelection();
      if (estimatePromptTokens(initial.markdown) > maxPromptTokens) {
        const origText = targetSlice.text;
        targetSlice.text = TRUNCATE_MARKER;
        const baseTokens = estimatePromptTokens(renderSelection().markdown);
        if (baseTokens <= maxPromptTokens) {
          let lo = 0;
          let hi = origText.length;
          let best = TRUNCATE_MARKER;
          while (lo <= hi) {
            const mid = Math.floor((lo + hi) / 2);
            const prefix = origText.slice(0, mid).trimEnd();
            targetSlice.text = prefix ? `${prefix}\n${TRUNCATE_MARKER}` : TRUNCATE_MARKER;
            if (estimatePromptTokens(renderSelection().markdown) <= maxPromptTokens) {
              best = targetSlice.text;
              lo = mid + 1;
            } else {
              hi = mid - 1;
            }
          }
          targetSlice.text = best;
        } else {
          const maxChars = Math.max(0, Math.floor(maxPromptTokens * 3.8) - TRUNCATE_MARKER.length - 1);
          const rawTrunc = `${initial.markdown.slice(0, maxChars).trimEnd()}\n${TRUNCATE_MARKER}`;
          return {
            markdown: rawTrunc,
            ...initial.stats,
            promptTokens: estimatePromptTokens(rawTrunc),
            truncated: true,
            depSignatureFiles: depSection.files,
            depSignatureSymbols: depSection.symbols,
            depSignatureTokens: depSection.tokens,
          };
        }
      }
    }
  }

  const finalRendered = renderSelection();
  return {
    markdown: finalRendered.markdown,
    ...finalRendered.stats,
    promptTokens: estimatePromptTokens(finalRendered.markdown),
    truncated: true,
    depSignatureFiles: depSection.files,
    depSignatureSymbols: depSection.symbols,
    depSignatureTokens: depSection.tokens,
  };
}

/** Fail-safe Context Pack builder invoked by `runForgeTask`; never throws. */
interface ContextPackInput {
  inferFocus?: boolean;
  worktreePath: string;
  specMarkdown: string;
  specPath?: string;
  config?: ContextPackConfig;
  complexity?: TaskComplexity;
  disabled?: boolean;
  isResume?: boolean;
  hasResumeConversationId?: boolean;
  contractChanged?: boolean;
}

function skipReasonFor(params: ContextPackInput): string | undefined {
  if (params.disabled === true) return 'cli-disabled';
  if (params.config?.enabled === false) return 'config-disabled';
  if (params.isResume && params.hasResumeConversationId && !params.config?.injectOnResume && !params.contractChanged) {
    return 'resume-existing-conversation';
  }
  return undefined;
}

type ForgePromptPack = Pick<ForgeContextPackResult, 'markdown' | 'summary'>;

/** Keep the SQLite index and query plan in the worker. Only the prompt and telemetry cross threads. */
export async function prepareForgeContextPack(
  params: ContextPackInput, log: (message: string) => void, signal?: AbortSignal,
): Promise<ForgePromptPack> {
  signal?.throwIfAborted();
  if (skipReasonFor(params)) return buildForgeContextPack(params);
  // Native workers do not use Vitest's TypeScript transform.
  const entry = new URL(import.meta.url.endsWith('.ts')
    ? '../../../dist/intelligence/context/context-pack-worker.js'
    : './context-pack-worker.js', import.meta.url);
  try {
    return await new Promise<ForgePromptPack>((resolve, reject) => {
      const worker = new Worker(entry, { workerData: params, execArgv: [] });
      let result: ForgePromptPack | undefined;
      let failure: Error | undefined;
      const abort = () => { void worker.terminate(); };
      worker.once('message', (value: ForgePromptPack) => { result = value; });
      worker.once('error', err => { failure = err; });
      worker.once('exit', code => {
        signal?.removeEventListener('abort', abort);
        if (signal?.aborted) reject(signal.reason);
        else if (failure || code !== 0 || !result) reject(failure ?? new Error(`Context worker exited without success (code ${code})`));
        else resolve(result);
      });
      signal?.addEventListener('abort', abort, { once: true });
    });
  } catch (error) {
    signal?.throwIfAborted();
    log(`[context-pack] worker failed; retrying synchronously: ${error instanceof Error ? error.message : String(error)}`);
    return buildForgeContextPack(params);
  }
}

export function buildForgeContextPack(params: ContextPackInput): ForgeContextPackResult {
  const startedMs = Date.now();
  const makeSkipped = (enabled: boolean, skipReason: string): ForgeContextPackResult => ({
    markdown: '',
    summary: {
      enabled,
      mode: 'skipped',
      indexedFiles: 0,
      includedFiles: 0,
      omittedFiles: 0,
      includedSlices: 0,
      omittedSlices: 0,
      candidatesCount: 0,
      promptTokens: 0,
      fullScanTokens: 0,
      compressionRatio: 1,
      truncated: false,
      durationMs: Math.max(0, Date.now() - startedMs),
      skipReason,
    },
  });

  const reason = skipReasonFor(params);
  if (reason) return makeSkipped(reason === 'resume-existing-conversation', reason);
  const reinjectedReason = params.isResume && params.hasResumeConversationId && !params.config?.injectOnResume
    ? 'contract-changed' : undefined;

  try {
    const { budgetTokens, maxPromptTokens } = resolveContextPackLimits(params.config, params.complexity);
    const enable1HopSignatures = params.config?.enable1HopSignatures ?? true;
    const renderOptions = {
      maxPromptTokens,
      ...(params.config?.max1HopSignatureTokens !== undefined ? { maxDepSignatureTokens: params.config.max1HopSignatureTokens } : {}),
    };
    let focusedPack: RenderedContextPack | undefined;
    let focusOutcome: ContextPackTelemetryEntry['focusOutcome'] =
      params.inferFocus || params.specMarkdown.includes('## Context Focus') ? 'no-candidate' : 'disabled';
    let ordinaryPromptTokens: number | undefined;
    const planned = planSpecContext({
      repoRoot: params.worktreePath,
      specMarkdown: params.specMarkdown,
      inferFocus: params.inferFocus === true,
      acceptFocus(candidate, baseline) {
        const pack = renderContextPackMarkdown(candidate, renderOptions);
        const signatures = candidate.plan.depSignatures?.reduce((sum, dep) => sum + dep.signatures.length, 0) ?? 0;
        if (pack.truncated || pack.omittedSlices || (pack.depSignatureSymbols ?? 0) < signatures) {
          focusOutcome = 'incomplete';
          return false;
        }
        if (baseline) {
          const ordinary = renderContextPackMarkdown({ index: candidate.index, plan: baseline }, renderOptions);
          if (pack.promptTokens >= ordinary.promptTokens) {
            focusOutcome = 'no-saving';
            return false;
          }
          ordinaryPromptTokens = ordinary.promptTokens;
        }
        focusOutcome = baseline ? 'adaptive' : 'explicit';
        focusedPack = pack;
        return true;
      },
      ...(params.specPath ? { specPath: params.specPath } : {}),
      options: {
        budgetTokens,
        ...(params.config?.smallFileLineThreshold !== undefined ? { smallFileLineThreshold: params.config.smallFileLineThreshold } : {}),
        ...(params.config?.enable1HopTests !== undefined ? { enable1HopTests: params.config.enable1HopTests } : {}),
        ...(params.config?.enable1HopSignatures !== undefined ? { enable1HopSignatures: params.config.enable1HopSignatures } : {}),
      },
    });
    const rendered = focusedPack ?? renderContextPackMarkdown(planned, renderOptions);
    const fullScanTokens = planned.plan.budget.fullScanTokens;
    const compressionRatio = fullScanTokens > 0 ? Number((rendered.promptTokens / fullScanTokens).toFixed(3)) : 1;
    const summary: ContextPackSummary = {
      enabled: true,
      mode: planned.plan.mode,
      ...(focusedPack ? { focusApplied: true } : {}),
      focusOutcome,
      ...(ordinaryPromptTokens !== undefined ? { ordinaryPromptTokens } : {}),
      specificity: planned.plan.specificity,
      indexedFiles: planned.index.indexedFiles,
      includedFiles: rendered.includedFiles,
      omittedFiles: rendered.omittedFiles,
      includedSlices: rendered.includedSlices,
      omittedSlices: rendered.omittedSlices,
      candidatesCount: planned.plan.candidates.length,
      promptTokens: rendered.promptTokens,
      fullScanTokens,
      compressionRatio,
      truncated: rendered.truncated,
      durationMs: Math.max(0, Date.now() - startedMs),
      depSignaturesEnabled: enable1HopSignatures,
      depSignatureFiles: rendered.depSignatureFiles ?? 0,
      depSignatureSymbols: rendered.depSignatureSymbols ?? 0,
      depSignatureTokens: rendered.depSignatureTokens ?? 0,
      ...(reinjectedReason ? { reinjectedReason } : {}),
    };
    return { markdown: rendered.markdown, summary, plan: planned.plan, index: planned.index };
  } catch (err: unknown) {
    const errorMessage = err instanceof Error ? err.message : String(err);
    return {
      markdown: '',
      summary: {
        enabled: true,
        mode: 'error',
        indexedFiles: 0,
        includedFiles: 0,
        omittedFiles: 0,
        includedSlices: 0,
        omittedSlices: 0,
        candidatesCount: 0,
        promptTokens: 0,
        fullScanTokens: 0,
        compressionRatio: 1,
        truncated: false,
        durationMs: Math.max(0, Date.now() - startedMs),
        errorMessage,
      },
    };
  }
}

/** Formats a single-line summary (<= 140 chars) for logs and forge digests. */
export function formatContextPackSummaryLine(summary: ContextPackSummary): string {
  let raw: string;
  if (summary.mode === 'skipped') {
    raw = `skipped (${summary.skipReason ?? 'disabled'})`;
  } else if (summary.mode === 'error') {
    raw = `error (${summary.errorMessage ?? 'unknown'})`;
  } else if (summary.mode === 'index-only') {
    const candPart = summary.candidatesCount > 0 && summary.includedFiles !== summary.candidatesCount
      ? `${summary.includedFiles}/${summary.candidatesCount}`
      : `${summary.candidatesCount}`;
    raw = `index-only ${candPart} cand, ${summary.promptTokens} tok${summary.truncated ? ', trunc' : ''}`;
  } else {
    const tokPart = summary.fullScanTokens > 0
      ? `${summary.promptTokens}/${summary.fullScanTokens} tok (${summary.compressionRatio}x)`
      : `${summary.promptTokens} tok`;
    const truncSuffix = !summary.truncated
      ? ''
      : summary.omittedFiles > 0 || summary.omittedSlices > 0
        ? `, trunc(-${summary.omittedFiles}f,-${summary.omittedSlices}s)`
        : ', trunc';
    const depPart = (summary.depSignatureFiles ?? 0) > 0
      ? `, +${summary.depSignatureFiles}dep(${summary.depSignatureSymbols ?? 0}sig)`
      : '';
    raw = `sliced ${summary.includedFiles} files, ${summary.includedSlices} slices${depPart}, ${tokPart}${truncSuffix}`;
  }
  if (summary.reinjectedReason && (summary.mode === 'sliced' || summary.mode === 'index-only')) {
    raw = `${raw} [reinjected: ${summary.reinjectedReason}]`;
  }
  const single = raw.replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
  const pts = Array.from(single);
  return pts.length <= 140 ? single : `${pts.slice(0, 137).join('')}...`;
}
