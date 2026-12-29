import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { normalizeWinPath } from '../../config.js';

export const CRUCIBLE_DOC_FILE_NAME = 'CRUCIBLE.md';
export const ESSENTIAL_DOC_FILE_NAME = 'ESSENTIAL.md';
export const MAX_CRUCIBLE_GUIDANCE_BYTES = 16_384;

const TRUNCATED_SUFFIX = '\n... [truncated]';

export type CrucibleGuidanceSource = 'file' | 'fallback' | 'none';
export type ProjectEssentialSource = 'file' | 'none';

export interface CrucibleGuidanceResult {
  source: CrucibleGuidanceSource;
  content: string;
  contentHash: string;
  truncated: boolean;
}

export interface ProjectEssentialResult {
  source: ProjectEssentialSource;
  content: string;
  contentHash: string;
  truncated: boolean;
}

export interface CrucibleGuidancePromptBlock {
  markdown: string;
  source: 'file' | 'fallback';
  contentHash: string;
  truncated: boolean;
}

export const INIT_CRUCIBLE_MD = [
  '# Crucible Operating Doctrine',
  '',
  'Crucible is a minimal task-execution and verification system grounded in **Clear Roles**, **Conceptual Integrity**, **Plan to Throw One Away**, and **Anti-Overengineering Discipline**.',
  '',
  '## 1. Focus on Essentials, Eliminate Non-Essentials (本質集中・非本質排除)',
  '',
  '### Essentials (3 Pillars)',
  '1. **Provable quality assurance:** Rely on deterministic build, typecheck, and behavior/invariant tests, plus evidence-based on-demand independent reviews that cleanly separate un-evaluability from actual quality defects.',
  '2. **Context isolation & reversibility:** Keep the planning chat separated from disposable isolated worktrees, and treat fast `cancel` as a first-class engineering choice.',
  '3. **Minimum facts for decisions:** Surface concise summaries and verifiable evidence rather than sprawling prose, raw logs, or speculative heuristics.',
  '',
  '### Non-Essentials (3 Classes to Refuse / Prune)',
  '1. **Hard-gating on proxy metrics:** Do not hard-block merging on global LOC caps, blocking structure warnings, or fixed wall-clock cutoffs; keep them informational/observational only.',
  '2. **Performative quality theater:** Reject single-model static prose-contract gating (`[DEAD_END]`), verbatim CSS/shader/constant-table mirror tests, and rework driven by low-severity L1–L3 advisory findings.',
  '3. **Overengineering & duplicate config truth:** Avoid non-essential KPIs, decorative UI, redundant flags, and duplicating volatile model IDs or numeric thresholds that belong in `crucible.config.json`.',
  '',
  '### 3-Question Elimination Test',
  'Before adding a rule, gate, check, test, or abstraction, ask:',
  '1. **Deletion test:** If this were removed, would real bug detection or structural soundness actually drop?',
  '2. **Minimum-gate test:** Must this hard-block execution/merge, or is observation/advisory sufficient?',
  '3. **Subtraction-first test:** Can we remove existing complexity or consolidate before adding a new mechanism?',
  '',
  '### Root-Cause & Structural Default (本質解の既定)',
  'For bug fixes, design/architecture proposals, process improvements, or spec authoring (not routine status checks or confirmations), default to root-cause, structural solutions:',
  '1. **Diagnose structure before patching:** Identify the underlying invariant, responsibility boundary, or mechanism causing the symptom rather than wrapping it in a local band-aid.',
  '2. **Prefer subtraction and single-truth fixes:** Check whether simplifying, consolidating, or removing conflicting logic solves the problem before adding new rules, flags, or heuristics.',
  '3. **State trade-offs plainly:** When a quick workaround is tempting, briefly note why it is rejected or only a fallback so the chosen direction remains structurally sound.',
  '',
  '### Evidence-First Execution & Paired Verification (根拠照合・選択保留・対確認)',
  '1. **Reconcile primary sources before editing:** Cross-check requirement, applicability scope, revision history, implementation, and test assumptions before changing code or tests.',
  '2. **Frame intent with 4 items:** Structure product docs (`ESSENTIAL.md`) and specs around **Purpose**, **Invariants with exceptions & release conditions**, **Discretion Scope**, and **Priority/Precedence**, linked to primary sources.',
  '3. **Choice-only deferral & 3-part handoff:** Defer only choice-dependent policy changes (presenting options, trade-offs, and guarantees lost) while proceeding with common fixes; separate handoff reports into **Fixed (with verification)**, **Pending Decision**, and **Unverified**.',
  '4. **3-judgment separation & paired verification:** Separate (a) current check pass/fail, (b) unresolved failure on the target state, and (c) merge eligibility. Design failure retention and release conditions as a pair, test rejection and post-fix recovery across execution order and mid-flight changes, and spot-check critical bug-fix tests against defect reintroduction.',
  '',
  '## 2. Operating Roles & Standard Lifecycle',
  '',
  '- **Planning Chat (Short-Lived Parent Chat / VS Code Chat):** Run `crucible overview` (`.crucible-runtime/overview.md`), refine requirements into WorkOrders, review concise summaries and `crucible stats`, and decide `crucible merge <slug>`, `crucible cancel <slug> --reason "..."`, `crucible abort <slug>`, `crucible revert <slug> --reason "..."`, or `crucible review <slug>`. Never run heavy edit/compile/debug loops directly in the planning chat.',
  '- **Manual spec authoring (only when explicitly requested):** Prefer `- **Complexity:**` (`simple` | `standard` | `complex`) in `specs/<slug>.md` so role routing resolves through `crucible.config.json` instead of pinning `- **Model:**`. Keep specs focused and decompose large work before implementing.',
  '- **Isolated Worktree Worker:** Delegate coding and verification loops to `crucible run <slug>` (or a subagent inside `.crucible-runtime/worktrees/<slug>`). While iterating, run only targeted tests for touched modules plus fast typecheck; leave full-suite verification to `run` / `verify`.',
  '- **Ontology-Scoped Review & On-Demand Zero-Context Review:** Default `crucible review <slug>` evaluates strictly against the Spec acceptance criteria, active Workspace Ontology (`docs/ontology/*.md`), and Coordinator rulings using a single model (`audit`). Findings are scored `1`–`5`; **only Levels `4` and `5` block merging** while `1`–`3` stay advisory. Run `crucible review <slug> --zero-context` only on demand when an artifact-only free critique is needed.',
  '- **Autonomous `O` Triage & Cost Tracking:** When findings are excessive or `maxReviewFixes` is exhausted, managed queue runs invoke bounded Tier 2 Coordinator triage (auto-escalating to Tier 3 human decisions when unresolved). Run `crucible stats` for STATSPACK spans, `crucible diagnose` for health checks, and `crucible cost sync` after native subagent sessions.',
  '',
  '## 3. Review Criteria & Durable State',
  '',
  '- **Review Rules & Criteria:** Maintain rules in `docs/ontology/*.md` (plus optional check files in `docs/rubrics/*.md`); validate ontology rules with `crucible rules check`.',
  '- **Project Essential Context (Optional):** Projects may optionally maintain a root `ESSENTIAL.md` for product intent, intentional exceptions/trade-offs, and an index to authoritative specs/docs; Crucible never scaffolds or overwrites it and injects it automatically when present.',
  '- **WorkOrders:** Use the local SQLite ledger for task instructions and reviews. Generated Markdown under `.crucible-runtime/work-orders/` is disposable. Update durable domain documentation only when product behavior or contracts change. Never commit runtime files.',
  '- **Cancel Is a First-Class Choice:** When structural distortion outweighs patching, execute `crucible cancel <slug> --reason "..."` to capture the post-mortem and reset cleanly.',
  '',
  '## 4. `[DEAD_END]` Single-Model Static Prose-Contract Gating',
  '',
  'Crucible must never gate routine `run` merging on a zero-tool single-model LLM reconstructing affirmative proofs of arbitrary prose contracts from bounded static source/test excerpts, and must never cache negative or inconclusive (`FAIL` / `INSUFFICIENT_EVIDENCE`) LLM results.',
  '',
  '## 5. Single Source of Truth',
  '',
  'Do not hardcode volatile model IDs, provider assignments, or numeric thresholds in doctrine docs or specs. `crucible.config.json` is the single source of truth for model routing, evaluator panels, consensus settings, and per-task limits.',
  '',
].join('\n');

export const INIT_SKILL_MD = [
  '---',
  'name: crucible',
  'description: Separate the planning chat (short-lived parent chat + VS Code Chat + .crucible-runtime/overview.md) from isolated worktree workers.',
  '---',
  '',
  '# Crucible Workflow',
  '1. Keep the planning chat short-lived (1-2 tasks/chat or use the VS Code Chat). Run `crucible overview` (`.crucible-runtime/overview.md`) and issue focused WorkOrders; avoid heavy `read_file`/media/build loops in the parent chat.',
  '2. Optional project context: maintain a root `ESSENTIAL.md` (never scaffolded or overwritten by Crucible) for product intent, intentional exceptions/trade-offs, and an index to authoritative specs/docs; Crucible injects it automatically when present.',
  '3. Delegate implementation via `crucible run <slug>` or a subagent inside `.crucible-runtime/worktrees/<slug>`. While iterating, run only targeted tests for touched modules and fast typecheck; leave full-suite verification to `run` / `verify`. Checkpoint at `verifyAttempts >= 2` or ~400-500 steps to decide continue vs `cancel`.',
  '4. Ontology-scoped review & on-demand zero-context review: default `crucible review <slug>` checks Spec acceptance criteria, active `docs/ontology/*.md` rules (validated with `crucible rules check`), and Coordinator rulings with a single model (`audit`, blocking only on L4-L5 findings). Run `crucible review <slug> --zero-context` only on demand for an artifact-only free critique.',
  '5. Merge, cancel & maintenance: decide `crucible merge <slug>` (`--reuse-review` for disjoint rebases), `crucible cancel <slug> --reason "..."`, `crucible abort <slug>`, `crucible revert <slug> --reason "..."`, `crucible stats`, `crucible diagnose`, and `crucible cost sync` (`.crucible-runtime/cost-report.md`; local fallback: `npm run crucible -- ...`). Model routing and per-task limits live solely in `crucible.config.json`.',
  '',
].join('\n');

export const COMPACT_CRUCIBLE_DOCTRINE = [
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

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function truncateUtf8Bytes(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const limit = Number.isFinite(maxBytes) && maxBytes >= 0 ? Math.floor(maxBytes) : MAX_CRUCIBLE_GUIDANCE_BYTES;
  const buf = Buffer.from(text, 'utf8');
  if (buf.byteLength <= limit) {
    return { text, truncated: false };
  }
  const suffixBytes = Buffer.byteLength(TRUNCATED_SUFFIX, 'utf8');
  if (limit <= suffixBytes) {
    return { text: TRUNCATED_SUFFIX.slice(0, limit), truncated: true };
  }
  let keep = limit - suffixBytes;
  // Walk back past any UTF-8 continuation bytes so we never split a multi-byte character.
  while (keep > 0 && keep < buf.byteLength && (buf[keep]! & 0xc0) === 0x80) {
    keep -= 1;
  }
  const head = buf.subarray(0, keep).toString('utf8').replace(/\uFFFD+$/, '');
  return { text: `${head}${TRUNCATED_SUFFIX}`, truncated: true };
}

function isPathContainedInRoot(realRoot: string, realTarget: string): boolean {
  const rel = path.relative(realRoot, realTarget);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function fallbackResult(fallback: 'compact' | 'none'): CrucibleGuidanceResult {
  if (fallback === 'compact') {
    return {
      source: 'fallback',
      content: COMPACT_CRUCIBLE_DOCTRINE,
      contentHash: sha256Hex(COMPACT_CRUCIBLE_DOCTRINE),
      truncated: false,
    };
  }
  return { source: 'none', content: '', contentHash: '', truncated: false };
}

type SafeRootMarkdownLoadResult =
  | { status: 'missing' }
  | { status: 'omitted' }
  | { status: 'loaded'; content: string; contentHash: string; truncated: boolean };

function loadSafeRootMarkdown(repoRoot: string, fileName: string, maxBytes: number): SafeRootMarkdownLoadResult {
  const root = normalizeWinPath(repoRoot);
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
    const realRoot = normalizeWinPath(fs.realpathSync(root));
    const realFile = normalizeWinPath(fs.realpathSync(filePath));
    if (!isPathContainedInRoot(realRoot, realFile)) {
      return { status: 'omitted' };
    }
    raw = fs.readFileSync(realFile, 'utf8');
  } catch {
    return { status: 'omitted' };
  }

  if (raw.trim().length === 0) {
    return { status: 'omitted' };
  }

  const { text, truncated } = truncateUtf8Bytes(raw.trim(), maxBytes);
  return {
    status: 'loaded',
    content: text,
    contentHash: sha256Hex(text),
    truncated,
  };
}

/**
 * Loads `<repoRoot>/CRUCIBLE.md` safely (non-symlink, realpath-contained, UTF-8 byte-safe truncation).
 * A blank/whitespace-only file explicitly opts out without triggering fallback.
 */
export function loadCrucibleGuidance(
  repoRoot: string,
  options?: { fallback?: 'compact' | 'none'; maxBytes?: number },
): CrucibleGuidanceResult {
  const fallback = options?.fallback ?? 'none';
  const maxBytes = options?.maxBytes ?? MAX_CRUCIBLE_GUIDANCE_BYTES;
  const loaded = loadSafeRootMarkdown(repoRoot, CRUCIBLE_DOC_FILE_NAME, maxBytes);
  if (loaded.status === 'missing') {
    return fallbackResult(fallback);
  }
  if (loaded.status === 'omitted') {
    return { source: 'none', content: '', contentHash: '', truncated: false };
  }
  return {
    source: 'file',
    content: loaded.content,
    contentHash: loaded.contentHash,
    truncated: loaded.truncated,
  };
}

/**
 * Loads optional project-owned `<repoRoot>/ESSENTIAL.md` safely with strictly zero fallback.
 * Missing, blank, symlinked, non-file, or escaping paths always return `source: 'none'`.
 */
export function loadProjectEssential(
  repoRoot: string,
  options?: { maxBytes?: number },
): ProjectEssentialResult {
  const maxBytes = options?.maxBytes ?? MAX_CRUCIBLE_GUIDANCE_BYTES;
  const loaded = loadSafeRootMarkdown(repoRoot, ESSENTIAL_DOC_FILE_NAME, maxBytes);
  if (loaded.status !== 'loaded') {
    return { source: 'none', content: '', contentHash: '', truncated: false };
  }
  return {
    source: 'file',
    content: loaded.content,
    contentHash: loaded.contentHash,
    truncated: loaded.truncated,
  };
}

/**
 * Formats loaded Crucible guidance (and optional project `ESSENTIAL.md`) as a prompt section block,
 * or returns `null` when both are unavailable/opted out.
 */
export function buildCrucibleGuidancePromptBlock(
  repoRoot: string,
  options?: { fallback?: 'compact' | 'none'; maxBytes?: number; includeEssential?: boolean },
): CrucibleGuidancePromptBlock | null {
  const doctrine = loadCrucibleGuidance(repoRoot, options);
  const essential = options?.includeEssential === false
    ? { source: 'none' as const, content: '', contentHash: '', truncated: false }
    : loadProjectEssential(
        repoRoot,
        options?.maxBytes !== undefined ? { maxBytes: options.maxBytes } : undefined,
      );
  if (doctrine.source === 'none' && essential.source === 'none') {
    return null;
  }

  const sections: string[] = [];
  if (doctrine.source !== 'none') {
    const heading = doctrine.source === 'file'
      ? '## Crucible Operating Doctrine (CRUCIBLE.md)'
      : '## Crucible Operating Doctrine (Built-in Default)';
    sections.push(`${heading}\n\n${doctrine.content}`);
  }
  if (essential.source === 'file') {
    sections.push(`## Project Essential Context (ESSENTIAL.md)\n\n${essential.content}`);
  }

  const contentHash = essential.source === 'none'
    ? doctrine.contentHash
    : sha256Hex(`${doctrine.source}:${doctrine.contentHash}\nessential:${essential.contentHash}`);

  return {
    markdown: sections.join('\n\n'),
    source: doctrine.source !== 'none' ? doctrine.source : 'file',
    contentHash,
    truncated: doctrine.truncated || essential.truncated,
  };
}
