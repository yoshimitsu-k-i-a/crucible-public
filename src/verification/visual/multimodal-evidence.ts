import * as fs from 'node:fs';
import * as path from 'node:path';
import { assertSafeRelPath, globToRegExp, normalizeWinPath } from '../../config.js';
import { invokeAgyReadOnlyJson, invokeAgyRunner } from '../../execution/runners/agy-runner.js';
import { invokeClaudeRunner } from '../../execution/runners/claude-runner.js';
import { invokeCodexReadOnlyJson, invokeCodexRunner } from '../../execution/runners/codex-runner.js';
import { withTempDir } from '../../execution/runners/process-runner.js';
import type {
  E2eEvidenceFile,
  E2eEvidenceKind,
  ProviderKind,
  RunnerRequest,
  RunnerSuccess,
  SemanticContractAttachMediaMode,
  SemanticContractCheckItem,
} from '../../types.js';

export const DEFAULT_MAX_MEDIA_FILES = 6;
export const DEFAULT_MAX_MEDIA_BYTES = 20 * 1024 * 1024;
export const DEFAULT_MAX_TOTAL_INLINE_TEXT_BYTES = 65_536;

const cmpPath = (p: string): string => (process.platform === 'win32' ? p.toLowerCase() : p);

const MEDIA_HINT_RE =
  /(?:\.(?:png|jpe?g|webp|gif|svg|bmp|avif|mp4|webm|mov|mkv|avi)(?:$|[/?#\s,])|\b(?:screenshot|screen\s*shot|video|render(?:s|ed|ing)?|image|visual|frame|clip|snapshot)\b|画像|動画|映像|ビデオ|スクショ|スクリーンショット|画面)/i;

const VISUAL_CRITERION_EN_RE =
  /\b(?:visual(?:ly)?|ui|ux|gui|screenshot|screen\s*shot|video|render(?:s|ed|ing)?|layout|viewport|canvas|animation|thumbnail|preview|overlap(?:s|ping)?|clipp(?:ed|ing)|pixel|contrast|color\s+scheme|alignment|spacing|sidebar|chart|graph|icon)\b/i;

const VISUAL_CRITERION_JA_RE =
  /(?:視覚|見た目|外観|レイアウト|画面|スクリーンショット|スクショ|動画|映像|ビデオ|画像|レンダリング|描画|表示崩れ|崩れ|配色|コントラスト|アニメーション|アイコン|グラフ|チャート|サムネイル|プレビュー|重なり|はみ出し|見切れ)/;

export function isMediaEvidenceKind(kind: E2eEvidenceKind): kind is 'image' | 'video' {
  return kind === 'image' || kind === 'video';
}

/** Resolves a repo-relative path strictly inside `rootDir` as a regular non-symlink file. */
export function resolveContainedEvidenceFile(
  rootDir: string,
  relPath: string,
): { absPath: string; relPath: string; size: number } | null {
  let safeRel: string;
  try {
    safeRel = assertSafeRelPath(relPath, 'evidence path');
  } catch {
    return null;
  }
  const root = normalizeWinPath(rootDir);
  const absPath = path.resolve(root, ...safeRel.split('/'));
  try {
    const st = fs.lstatSync(absPath);
    if (st.isSymbolicLink() || !st.isFile()) return null;
    const realRoot = cmpPath(fs.realpathSync(root));
    const realFile = cmpPath(fs.realpathSync(absPath));
    if (realFile !== realRoot && !realFile.startsWith(`${realRoot}${path.sep}`)) return null;
    return { absPath, relPath: safeRel, size: st.size };
  } catch {
    return null;
  }
}

/** Returns true when inline text evidence exceeds per-file or total inline byte caps. */
export function hasTruncatedTextEvidence(
  evidenceFiles: readonly E2eEvidenceFile[],
  maxTextBytesPerFile: number,
  maxTotalInlineTextBytes = DEFAULT_MAX_TOTAL_INLINE_TEXT_BYTES,
): boolean {
  let totalTextBytes = 0;
  for (const f of evidenceFiles) {
    if (f.kind !== 'text') continue;
    if (f.bytes > maxTextBytesPerFile) return true;
    totalTextBytes += f.bytes;
    if (totalTextBytes > maxTotalInlineTextBytes) return true;
  }
  return false;
}

interface CompiledHint {
  normalized: string;
  lower: string;
  hasSlash: boolean;
  hasGlob: boolean;
  regex: RegExp | null;
}

function compileEvidenceHints(hints?: readonly string[]): CompiledHint[] {
  if (!hints || hints.length === 0) return [];
  const seen = new Set<string>();
  const compiled: CompiledHint[] = [];
  for (const rawHint of hints) {
    if (!rawHint) continue;
    for (const part of rawHint.split(',')) {
      let norm = part.trim().replace(/^`+|`+$/g, '').trim().replace(/\\/g, '/');
      norm = norm.replace(/^(?:\.\/)+/, '').replace(/^\/+/, '');
      if (norm.toLowerCase().startsWith('evidence/')) {
        norm = norm.slice('evidence/'.length);
      }
      if (!norm) continue;
      const lower = norm.toLowerCase();
      if (seen.has(lower)) continue;
      seen.add(lower);
      const hasGlob = norm.includes('*') || norm.includes('?');
      compiled.push({
        normalized: norm,
        lower,
        hasSlash: norm.includes('/'),
        hasGlob,
        regex: hasGlob ? new RegExp(globToRegExp(norm).source, 'i') : null,
      });
    }
  }
  return compiled;
}

function matchesAnyHint(relPath: string, hints: readonly CompiledHint[]): boolean {
  if (hints.length === 0) return false;
  const normRel = relPath.replace(/\\/g, '/');
  const relLower = normRel.toLowerCase();
  const baseName = path.posix.basename(normRel);
  const baseLower = baseName.toLowerCase();
  for (const hint of hints) {
    if (relLower === hint.lower || baseLower === hint.lower) return true;
    if (hint.hasGlob && hint.regex) {
      if (hint.regex.test(normRel) || (!hint.hasSlash && hint.regex.test(baseName))) return true;
    } else if (relLower.includes(hint.lower)) {
      return true;
    }
  }
  return false;
}

export interface SelectPrioritizedEvidenceParams {
  files: readonly E2eEvidenceFile[];
  evidenceHints?: readonly string[];
  maxFiles?: number;
  maxMediaFiles?: number;
  maxMediaBytes?: number;
}

export interface SelectPrioritizedEvidenceResult {
  selected: E2eEvidenceFile[];
  truncatedCount: number;
  omittedMediaCount: number;
  mediaFileCount: number;
  mediaBytes: number;
}

/** Computes total media file count and byte size independently of AI prompt caps. */
export function summarizeEvidenceMedia(files: readonly E2eEvidenceFile[]): { mediaFileCount: number; mediaBytes: number } {
  let mediaFileCount = 0;
  let mediaBytes = 0;
  for (const file of files) {
    if (!isMediaEvidenceKind(file.kind)) continue;
    mediaFileCount += 1;
    mediaBytes += file.bytes;
  }
  return { mediaFileCount, mediaBytes };
}

/** Pure non-destructive selector for downstream AI prompt attachments; never mutates or deletes archived artifacts. */
export function selectPrioritizedEvidence(
  params: SelectPrioritizedEvidenceParams,
): SelectPrioritizedEvidenceResult {
  const hints = compileEvidenceHints(params.evidenceHints);
  const maxFiles = params.maxFiles ?? Number.POSITIVE_INFINITY;
  const maxMediaFiles = params.maxMediaFiles ?? DEFAULT_MAX_MEDIA_FILES;
  const maxMediaBytes = params.maxMediaBytes ?? DEFAULT_MAX_MEDIA_BYTES;

  const prioritized = params.files.map((file) => ({
    file,
    matched: matchesAnyHint(file.relPath, hints),
  }));
  prioritized.sort((a, b) => {
    if (a.matched !== b.matched) return a.matched ? -1 : 1;
    return a.file.relPath < b.file.relPath ? -1 : a.file.relPath > b.file.relPath ? 1 : 0;
  });

  const selected: E2eEvidenceFile[] = [];
  let mediaFileCount = 0;
  let mediaBytes = 0;
  let omittedMediaCount = 0;

  for (const entry of prioritized) {
    const { file } = entry;
    const isMedia = isMediaEvidenceKind(file.kind);
    if (selected.length >= maxFiles) {
      if (isMedia) omittedMediaCount += 1;
      continue;
    }
    if (isMedia) {
      if (mediaFileCount >= maxMediaFiles || mediaBytes + file.bytes > maxMediaBytes) {
        omittedMediaCount += 1;
        continue;
      }
      mediaFileCount += 1;
      mediaBytes += file.bytes;
    }
    selected.push(file);
  }

  return {
    selected,
    truncatedCount: params.files.length - selected.length,
    omittedMediaCount,
    mediaFileCount,
    mediaBytes,
  };
}

/** Decides whether archived media should be attached for semantic contract evaluation. */
export function shouldAttachMediaForSemanticChecks(
  checks: readonly Pick<SemanticContractCheckItem, 'criterion' | 'evidenceHint'>[],
  mode: SemanticContractAttachMediaMode = 'auto',
): boolean {
  if (mode === 'never') return false;
  if (mode === 'always') return true;
  for (const check of checks) {
    if (check.evidenceHint && MEDIA_HINT_RE.test(check.evidenceHint)) return true;
    if (VISUAL_CRITERION_EN_RE.test(check.criterion) || VISUAL_CRITERION_JA_RE.test(check.criterion)) {
      return true;
    }
  }
  return false;
}

export interface MultimodalProviderRunners {
  agy?: (req: RunnerRequest) => Promise<RunnerSuccess>;
  agyReadOnly?: typeof invokeAgyReadOnlyJson;
  codex?: (req: RunnerRequest) => Promise<RunnerSuccess>;
  codexReadOnly?: typeof invokeCodexReadOnlyJson;
  claude?: typeof invokeClaudeRunner;
}

export interface MultimodalEvaluatorRequest {
  stagingDir?: string;
  provider: ProviderKind;
  model: string;
  effort: string;
  prompt: string;
  jsonSchema: Record<string, unknown>;
  timeoutMs: number;
  stagedFiles: E2eEvidenceFile[];
  env: NodeJS.ProcessEnv;
}

export interface StageAndDispatchMultimodalEvalParams {
  sourceRoot: string;
  files: readonly E2eEvidenceFile[];
  provider: ProviderKind;
  model: string;
  effort: string;
  jsonSchema: Record<string, unknown>;
  timeoutMs: number;
  env: NodeJS.ProcessEnv;
  buildPrompt: (ctx: { stagingDir?: string; stagedFiles: E2eEvidenceFile[] }) => string;
  requireStaging?: boolean;
  tempDirPrefix?: string;
  contextLabel?: string;
  truncatedCount?: number;
  promptSelection?: Omit<SelectPrioritizedEvidenceParams, 'files'>;
  maxTextBytesPerFile?: number;
  maxTotalInlineTextBytes?: number;
  hasTruncatedText?: boolean;
  evaluatorFn?: (req: MultimodalEvaluatorRequest) => Promise<RunnerSuccess>;
  providerRunners?: MultimodalProviderRunners;
  withTempDirImpl?: typeof withTempDir;
}

export interface StageAndDispatchMultimodalEvalResult {
  runnerRes: RunnerSuccess;
  stagedFiles: E2eEvidenceFile[];
  usedStaging: boolean;
  selection?: SelectPrioritizedEvidenceResult;
}

/** Stages multimodal evidence into a temp dir when needed and dispatches by provider capability. */
export async function stageAndDispatchMultimodalEval(
  params: StageAndDispatchMultimodalEvalParams,
): Promise<StageAndDispatchMultimodalEvalResult> {
  const { provider, model, effort, jsonSchema, timeoutMs, env } = params;
  const label = params.contextLabel ?? 'evaluator';
  const runners = params.providerRunners;
  const selection = params.promptSelection
    ? selectPrioritizedEvidence({ files: params.files, ...params.promptSelection })
    : undefined;
  const dispatchFiles = selection ? selection.selected : params.files;
  const effectiveTruncatedCount = params.truncatedCount ?? selection?.truncatedCount ?? 0;

  if (dispatchFiles.length === 0 && !params.requireStaging) {
    const prompt = params.buildPrompt({ stagedFiles: [] });
    let runnerRes: RunnerSuccess;
    if (params.evaluatorFn) {
      runnerRes = await params.evaluatorFn({
        provider,
        model,
        effort,
        prompt,
        jsonSchema,
        timeoutMs,
        stagedFiles: [],
        env,
      });
    } else {
      const promptOnlyRunner =
        provider === 'codex'
          ? (runners?.codex ?? invokeCodexRunner)
          : provider === 'claude'
            ? (runners?.claude ?? invokeClaudeRunner)
            : (runners?.agy ?? invokeAgyRunner);
      runnerRes = await promptOnlyRunner({ model, effort, prompt, jsonSchema, timeoutMs, env });
    }
    return { runnerRes, stagedFiles: [], usedStaging: false, ...(selection ? { selection } : {}) };
  }

  if (!params.evaluatorFn) {
    if (provider === 'codex') {
      const unsupported = dispatchFiles.filter((f) => f.kind === 'video' || f.kind === 'binary');
      if (unsupported.length > 0) {
        throw new Error(
          `${label}.provider="codex" supports text and image evidence only and cannot inspect video/binary files (${unsupported.map((f) => f.relPath).join(', ')}). Use provider: "agy" for video or binary evidence.`,
        );
      }
    } else if (provider === 'claude') {
      const nonText = dispatchFiles.filter((f) => f.kind !== 'text');
      const textTruncated =
        params.hasTruncatedText === true ||
        (params.maxTextBytesPerFile !== undefined
          ? hasTruncatedTextEvidence(
              dispatchFiles,
              params.maxTextBytesPerFile,
              params.maxTotalInlineTextBytes ?? DEFAULT_MAX_TOTAL_INLINE_TEXT_BYTES,
            )
          : false);
      if (nonText.length > 0 || effectiveTruncatedCount > 0 || textTruncated) {
        throw new Error(
          `${label}.provider="claude" runs in \`--tools ""\` prompt-only mode and cannot inspect staged media or truncated files. Use provider: "agy" for video/images/files or provider: "codex" for images/text.`,
        );
      }
    }
  }

  const runWithTemp = params.withTempDirImpl ?? withTempDir;
  const prefix = params.tempDirPrefix ?? 'crucible-mm-stage-';
  return runWithTemp(prefix, async (stagingDir) => {
    const stagedFiles: E2eEvidenceFile[] = dispatchFiles.map((file) => {
      const safeRel = assertSafeRelPath(file.relPath, 'evidence relPath');
      const sourceRel = file.archivedPath ?? file.relPath;
      const resolved = resolveContainedEvidenceFile(params.sourceRoot, sourceRel);
      if (!resolved) {
        throw new Error(`Refusing to stage missing or unsafe evidence file: "${sourceRel}".`);
      }
      const stagedRelPath = `evidence/${safeRel}`;
      const dst = path.join(stagingDir, ...stagedRelPath.split('/'));
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(resolved.absPath, dst);
      return { ...file, relPath: safeRel, stagedRelPath };
    });

    const prompt = params.buildPrompt({ stagingDir, stagedFiles });
    let runnerRes: RunnerSuccess;
    if (params.evaluatorFn) {
      runnerRes = await params.evaluatorFn({
        stagingDir,
        provider,
        model,
        effort,
        prompt,
        jsonSchema,
        timeoutMs,
        stagedFiles,
        env,
      });
    } else if (provider === 'codex') {
      const images = stagedFiles
        .filter((f) => f.kind === 'image')
        .map((f) => path.join(stagingDir, ...f.stagedRelPath!.split('/')));
      const codexRunner = runners?.codexReadOnly ?? invokeCodexReadOnlyJson;
      runnerRes = await codexRunner({
        cwd: stagingDir,
        model,
        effort,
        prompt,
        jsonSchema,
        ...(images.length > 0 ? { images } : {}),
        timeoutMs,
        env,
      });
    } else if (provider === 'claude') {
      const claudeRunner = runners?.claude ?? invokeClaudeRunner;
      runnerRes = await claudeRunner({ model, effort, prompt, jsonSchema, timeoutMs, env });
    } else {
      const agyRunner = runners?.agyReadOnly ?? invokeAgyReadOnlyJson;
      runnerRes = await agyRunner({ cwd: stagingDir, model, effort, prompt, jsonSchema, allowCommands: false, timeoutMs, env });
    }

    return { runnerRes, stagedFiles, usedStaging: true, ...(selection ? { selection } : {}) };
  });
}
