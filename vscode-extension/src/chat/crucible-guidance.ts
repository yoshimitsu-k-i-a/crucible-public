import * as fs from 'node:fs';
import * as path from 'node:path';

export const CRUCIBLE_DOC_FILE_NAME = 'CRUCIBLE.md';
export const ESSENTIAL_DOC_FILE_NAME = 'ESSENTIAL.md';
export const MAX_CRUCIBLE_GUIDANCE_BYTES = 16_384;

const TRUNCATED_SUFFIX = '\n... [truncated]';

export const COMPACT_CONSULTATION_CRUCIBLE_DOCTRINE = [
  'Focus on Essentials, Eliminate Non-Essentials (本質集中・非本質排除):',
  '- Essentials: (1) deterministic build/typecheck/behavior & invariant tests plus evidence-based on-demand independent review; (2) planning chat vs isolated worktree isolation and fast `cancel`; (3) concise summaries and verifiable facts.',
  '- Non-Essentials (refuse/prune): (1) hard-gating on proxy metrics (global LOC caps, blocking structure checks, fixed wall-clock cutoffs); (2) performative quality theater (single-model static prose-contract gating, verbatim mirror tests, L1-L3 rework); (3) overengineering or duplicating `crucible.config.json` thresholds/model IDs.',
  '- 3-Question Elimination Test: (1) Deletion test — does removing it actually lower bug detection or soundness? (2) Minimum-gate test — must it hard-block, or is observation enough? (3) Subtraction-first test — can existing complexity be removed before adding more?',
  '- Root-Cause Default: For bug fixes, design/architecture proposals, process improvements, or spec authoring (not routine status checks or confirmations), diagnose the underlying invariant, responsibility boundary, or mechanism before patching; prefer subtraction and single-truth fixes over band-aids; and state plainly why a quick workaround is rejected or only a fallback.',
  '- Evidence & Discretion: Reconcile primary sources (requirement, scope, revision history, code, tests) before editing; frame `ESSENTIAL.md`/specs with 4 items (Purpose, Invariants with exceptions & release conditions, Discretion Scope, Priority/Precedence); defer only choice-dependent policy changes (options, trade-offs, guarantees lost) while proceeding with common fixes; separate handoffs into Fixed (with verification), Pending Decision, and Unverified.',
  '- Paired Verification: Separate current check pass/fail, unresolved failure on target state, and merge eligibility; pair failure retention with release conditions; test rejection and post-fix recovery across order and mid-flight changes; spot-check critical bug-fix tests against defect reintroduction.',
  '- `[DEAD_END]` Guardrail: never gate routine `run` on zero-tool single-model static prose-contract proof, and never cache `FAIL` / `INSUFFICIENT_EVIDENCE` LLM results.',
  '- Config Truth: prefer `- **Complexity:**` over pinned `- **Model:**` and treat `crucible.config.json` as the single source of truth.',
].join('\n');

function truncateUtf8Bytes(text: string, maxBytes: number): string {
  const limit = Number.isFinite(maxBytes) && maxBytes >= 0 ? Math.floor(maxBytes) : MAX_CRUCIBLE_GUIDANCE_BYTES;
  const buf = Buffer.from(text, 'utf8');
  if (buf.byteLength <= limit) {
    return text;
  }
  const suffixBytes = Buffer.byteLength(TRUNCATED_SUFFIX, 'utf8');
  if (limit <= suffixBytes) {
    return TRUNCATED_SUFFIX.slice(0, limit);
  }
  let keep = limit - suffixBytes;
  // Walk back past UTF-8 continuation bytes so multi-byte characters are never split.
  while (keep > 0 && keep < buf.byteLength && (buf[keep]! & 0xc0) === 0x80) {
    keep -= 1;
  }
  const head = buf.subarray(0, keep).toString('utf8').replace(/\uFFFD+$/, '');
  return `${head}${TRUNCATED_SUFFIX}`;
}

function isPathContainedInRoot(realRoot: string, realTarget: string): boolean {
  const rel = path.relative(realRoot, realTarget);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

type SafeRootMarkdownResult =
  | { status: 'missing' }
  | { status: 'omitted' }
  | { status: 'loaded'; body: string };

function readSafeRootMarkdown(repoRoot: string, fileName: string, maxBytes: number): SafeRootMarkdownResult {
  if (!repoRoot || typeof repoRoot !== 'string') {
    return { status: 'omitted' };
  }
  const root = path.resolve(repoRoot);
  const filePath = path.join(root, fileName);

  let st: fs.Stats;
  try {
    st = fs.lstatSync(filePath);
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return { status: 'missing' };
    }
    return { status: 'omitted' };
  }

  if (st.isSymbolicLink() || !st.isFile()) {
    return { status: 'omitted' };
  }

  let raw: string;
  try {
    const realRoot = fs.realpathSync(root);
    const realFile = fs.realpathSync(filePath);
    if (!isPathContainedInRoot(realRoot, realFile)) {
      return { status: 'omitted' };
    }
    raw = fs.readFileSync(realFile, 'utf8');
  } catch {
    return { status: 'omitted' };
  }

  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { status: 'omitted' };
  }

  return { status: 'loaded', body: truncateUtf8Bytes(trimmed, maxBytes) };
}

/**
 * Loads optional project-owned `<repoRoot>/ESSENTIAL.md` for fresh VS Code Consultation Chat prompts.
 * Rejects symlinks/directories/escapes and blank files, with strictly zero fallback.
 */
export function buildConsultationEssentialBlock(
  repoRoot: string,
  options?: { maxBytes?: number },
): string | null {
  const maxBytes = options?.maxBytes ?? MAX_CRUCIBLE_GUIDANCE_BYTES;
  const res = readSafeRootMarkdown(repoRoot, ESSENTIAL_DOC_FILE_NAME, maxBytes);
  if (res.status !== 'loaded') {
    return null;
  }
  return `## Project Essential Context (ESSENTIAL.md)\n\n${res.body}`;
}

/**
 * Loads `<repoRoot>/CRUCIBLE.md` (and optional `<repoRoot>/ESSENTIAL.md`) for fresh VS Code Consultation Chat prompts.
 * Rejects symlinks/directories/escapes, omits blank opt-out files,
 * and falls back to the compact built-in doctrine when `CRUCIBLE.md` is absent.
 */
export function buildConsultationCrucibleGuidanceBlock(
  repoRoot: string,
  options?: { maxBytes?: number },
): string | null {
  if (!repoRoot || typeof repoRoot !== 'string') {
    return null;
  }
  const maxBytes = options?.maxBytes ?? MAX_CRUCIBLE_GUIDANCE_BYTES;
  const doctrineRes = readSafeRootMarkdown(repoRoot, CRUCIBLE_DOC_FILE_NAME, maxBytes);
  const doctrineBlock = doctrineRes.status === 'loaded'
    ? `## Crucible Operating Doctrine (CRUCIBLE.md)\n\n${doctrineRes.body}`
    : doctrineRes.status === 'missing'
      ? `## Crucible Operating Doctrine (Built-in Default)\n\n${COMPACT_CONSULTATION_CRUCIBLE_DOCTRINE}`
      : null;
  const essentialBlock = buildConsultationEssentialBlock(repoRoot, options);
  const blocks = [doctrineBlock, essentialBlock].filter((b): b is string => b !== null);
  return blocks.length > 0 ? blocks.join('\n\n') : null;
}
