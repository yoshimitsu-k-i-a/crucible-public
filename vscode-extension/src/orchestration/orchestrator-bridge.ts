import { execFile } from 'node:child_process';
import { resolveNodeCliArgs, resolveWindowsSafeSpawn } from '../chat/chat-runner.js';

export type OrchestratorLane = 'design' | 'impl' | 'review' | 'merge';
export type OrchestratorComplexity = 'simple' | 'standard' | 'complex';
export type OrchestratorGateMode = 'auto' | 'manual';

export interface OrchestratorItemView {
  id: string;
  slug: string;
  title: string;
  stage: string;
  complexity: string;
  scopeGlobs: string[];
  dependsOn: string[];
  sourceChatId?: string | null | undefined;
  activeSessionId?: string | null | undefined;
  blockedReason?: string | null | undefined;
  integrationBatchId?: string | null | undefined;
  targetBranch?: string | null | undefined;
  updatedAt?: string | null | undefined;
  gatePolicy?: { designApproval: OrchestratorGateMode; mergeApproval: OrchestratorGateMode } | undefined;
}

export interface OrchestratorDeferredView {
  itemId: string;
  slug: string;
  lane: OrchestratorLane;
  reason: string;
  details?: string[] | undefined;
}

export interface ActiveBallHolderView {
  spanId: string;
  workOrderId: string;
  actor: string;
  stage: string;
  startedAt: string;
  elapsedMs: number;
  attemptNo: number;
  model: string | null;
  detailSummary: string | null;
}

export interface StageTelemetrySummaryView {
  stage: string;
  actor: string;
  count: number;
  runningCount: number;
  passedCount: number;
  failedCount: number;
  totalDurationMs: number;
  avgDurationMs: number;
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  totalTokens: number;
  costJpy: number;
}

export interface TaskProcessTelemetrySummaryView {
  workOrderId: string;
  category: string;
  actor: string;
  status: string;
  count: number;
  totalDurationMs: number;
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  totalTokens: number;
  costJpy: number;
  firstStartedAt: string;
  lastUpdatedAt: string;
}

export interface TaskTelemetrySummaryView {
  workOrderId: string;
  chatSessionId: string | null;
  currentActor: string;
  currentStage: string;
  status: string;
  spanCount: number;
  totalDurationMs: number;
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  totalTokens: number;
  costJpy: number;
  stageCounts: Record<string, number>;
  firstStartedAt?: string | undefined;
  lastUpdatedAt: string;
}

export interface OrchestratorGovernanceTelemetryView {
  escalationCount: number;
  openEscalationCount: number;
  alertCount: number;
  openAlertCount: number;
  decisionCount: number;
  tier2DecisionCount: number;
  tier3DecisionCount: number;
  humanDecisionRequestCount: number;
  pendingHumanDecisionCount: number;
  inspectCount: number;
  escalationsByWorkOrder: Record<string, number>;
}

export interface TaskInteractionSummaryView {
  workOrderId: string;
  directivesFromO: number;
  requestsToO: number;
  openRequestsToO: number;
  reworkCount: number;
  reviewFeedbackCount: number;
  hotspotScore: number;
  isHotspot: boolean;
}

export interface IntegrationInteractionSummaryView {
  productReviewCount: number;
  integrationOutcomeCount: number;
  alertCount: number;
  openAlertCount: number;
  rejectedCount: number;
  exchangesByWorkOrder: Record<string, number>;
}

export interface ExecutionTimelineEventView {
  id: string;
  timestamp: string;
  category: 'decision' | 'log';
  kind: string;
  actor: string;
  workOrderId: string | null;
  status: string;
  severity: 'info' | 'success' | 'warn' | 'error';
  title: string;
  detail: string | null;
  durationMs?: number | undefined;
}

export interface ExecutionHourlyTaskBucketView {
  inferMs: number;
  localMs: number;
  spans: number;
  failCount: number;
}

export interface ExecutionHourlyBucketView {
  hourKey: string;
  label: string;
  spans: number;
  failCount: number;
  inferMs: number;
  localMs: number;
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  costJpy: number;
  attachmentBytes: number;
  attachmentCount: number;
  byTask: Record<string, ExecutionHourlyTaskBucketView>;
}

export interface ExecutionAttachmentSummaryView {
  id: string;
  mediaType: string;
  sizeBytes: number;
  createdAt: string;
  hourKey: string;
}

export interface ActorTelemetrySummaryView {
  actor: string;
  count: number;
  failedCount: number;
  totalDurationMs: number;
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  totalTokens: number;
  costJpy: number;
}

export interface IntegrationBatchTelemetrySummaryView {
  batchId: string;
  status: string;
  stagedSlugs: string[];
  triageAttempts: number;
  failureReason: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ExecutionTelemetryView {
  verifiedImplementations?: string[];
  generatedAt: string;
  chatSessionId?: string | null | undefined;
  sidebar?: { running: string[]; scopePending: string[] };
  activeBallHolders: ActiveBallHolderView[];
  workerFanOut: {
    totalTasks: number;
    activeWorkers: number;
    activeByActor: Record<string, number>;
  };
  governance?: OrchestratorGovernanceTelemetryView | undefined;
  taskInteractions?: Record<string, TaskInteractionSummaryView> | undefined;
  integrationInteractions?: IntegrationInteractionSummaryView | undefined;
  timelineEvents?: ExecutionTimelineEventView[] | undefined;
  stageSummary: StageTelemetrySummaryView[];
  subStageSummary?: StageTelemetrySummaryView[] | undefined;
  processSummaries?: TaskProcessTelemetrySummaryView[] | undefined;
  taskSummaries: TaskTelemetrySummaryView[];
  hourlyBuckets?: ExecutionHourlyBucketView[] | undefined;
  attachments?: ExecutionAttachmentSummaryView[] | undefined;
  actorSummaries?: ActorTelemetrySummaryView[] | undefined;
  batches?: IntegrationBatchTelemetrySummaryView[] | undefined;
  totals: {
    spanCount: number;
    totalDurationMs: number;
    inputTokens: number;
    cachedTokens: number;
    outputTokens: number;
    totalTokens: number;
    costJpy: number;
  };
  mermaid: string;
  mermaidSvg?: string | undefined;
}

export interface PendingHumanDecisionView {
  terminalTargetsOnly?: boolean;
  id: string;
  workOrderId: string;
  affectedWorkOrders: string[];
  sourceChatId?: string | null | undefined;
  reason: string;
  summary: string;
  options: string[];
  occurrenceCount?: number | undefined;
  createdAt: string;
  updatedAt: string;
}

export interface OrchestratorTriageOutcomeView {
  workOrderId: string;
  triggerId: string;
  triggerKind: string;
  status: 'resolved_tier2' | 'escalated_human' | 'unresolved' | 'skipped_no_trigger';
  attempt: number;
  summary: string;
}

export interface OrchestratorSnapshotView {
  recentPromotions?: { batchId: string; chatSessionId: string; slugs: string[]; head: string }[];
  recentMerged?: Pick<OrchestratorItemView, 'id' | 'slug' | 'stage' | 'sourceChatId' | 'targetBranch'>[];
  items: OrchestratorItemView[];
  activeSessions: Array<{ id: string; itemId: string; slug?: string | undefined; lane: OrchestratorLane; status: string }>;
  plan: {
    launchable: Array<{ itemId: string; slug: string; lane: OrchestratorLane }>;
    deferred: OrchestratorDeferredView[];
    activeCounts: { design: number; impl: number; review?: number | undefined; merge: number };
  };
  pendingHumanDecisions?: PendingHumanDecisionView[] | undefined;
  telemetry?: ExecutionTelemetryView | undefined;
}

export interface OrchestratorCancelResultView {
  item: OrchestratorItemView;
  cancelledSessions: Array<{ id: string; lane: OrchestratorLane }>;
}

export interface OrchestratorRunResultView {
  mode: 'once' | 'process-queue';
  ticksExecuted: number;
  claimedCount?: number | undefined;
  completed: Array<{ lane: OrchestratorLane; item: OrchestratorItemView }>;
  failed: Array<{ lane: OrchestratorLane; item: OrchestratorItemView; error?: string | undefined }>;
  triaged?: OrchestratorTriageOutcomeView[] | undefined;
  snapshot?: OrchestratorSnapshotView | undefined;
  stoppedByLimit?: boolean | undefined;
}

export interface OrchestratorReconcileResultView {
  reconciled: Array<{ item: OrchestratorItemView; session: { id: string; lane: OrchestratorLane } }>;
  reconciledSpans?: Array<{ spanId: string; workOrderId: string; stage: string; status: string }> | undefined;
  autoRetried?: OrchestratorItemView[] | undefined;
}

export type ParsedOrchestratorCommand =
  | { kind: 'status'; includeTerminal: boolean; serial?: boolean | undefined; maxConcurrentImpl?: number | undefined; chatId?: string | undefined }
  | {
      kind: 'submit';
      slug: string;
      title: string;
      requestText: string;
      complexity?: OrchestratorComplexity | undefined;
      scopeGlobs: string[];
      dependsOn: string[];
      designGate?: OrchestratorGateMode | undefined;
      mergeGate?: OrchestratorGateMode | undefined;
      skipDesign?: boolean | undefined;
    }
  | { kind: 'approve'; target: string }
  | { kind: 'retry'; target: string; stage?: OrchestratorLane | undefined }
  | { kind: 'cancel'; target: string; reason?: string | undefined }
  | { kind: 'run'; mode: 'once' | 'process-queue'; skipMerge: boolean; serial?: boolean | undefined; maxConcurrentImpl?: number | undefined }
  | { kind: 'reconcile'; staleAfterMs?: number | undefined; deadOnly?: boolean | undefined; autoRetry?: boolean | undefined }
  | { kind: 'error'; error: string };

export type ExecutableOrchestratorCommand = Exclude<ParsedOrchestratorCommand, { kind: 'error' }>;

export type OrchestratorExecRunner = (
  command: string,
  args: readonly string[],
  opts: { cwd: string; env: NodeJS.ProcessEnv; windowsHide: boolean; maxBuffer: number },
) => Promise<{ stdout: string; stderr: string }>;

export interface RunOrchestratorCliParams {
  repoRoot: string;
  command: ExecutableOrchestratorCommand;
  chatId?: string | undefined;
  cliPath?: string | undefined;
  env?: NodeJS.ProcessEnv | undefined;
  execRunner?: OrchestratorExecRunner | undefined;
}

export type RunOrchestratorCommandFn = (params: RunOrchestratorCliParams) => Promise<string>;

const SAFE_SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MAX_EXEC_BUFFER = 4 * 1024 * 1024;
const USAGE_HELP = [
  'Usage: `/queue` (task queue)',
  '- `/queue [status] [--all] [--max-impl N]` — Show lanes and waiting items',
  '- `/queue submit <slug> <requirements...> [--complexity simple|standard|complex] [--scope a,b] [--depends-on s1,s2] [--design-gate auto|manual] [--merge-gate auto|manual] [--skip-design]`',
  '- `/queue approve <id-or-slug>` — Approve design or merge',
  '- `/queue retry <id-or-slug> [--stage design|impl|merge]` — Requeue a failed or blocked item',
  '- `/queue cancel <id-or-slug> [reason...]` — Cancel an item and its active sessions',
  '- `/queue run [--once|--process-queue|--drain] [--no-merge] [--serial] [--max-impl N]` — Run the pipeline',
  '- `/queue reconcile [--stale-ms N]` — Reclaim stale sessions',
].join('\n');

function tokenizeArgs(input: string): string[] | null {
  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  let inToken = false;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!;
    if (quote) {
      if (ch === '\\' && i + 1 < input.length && (input[i + 1] === quote || input[i + 1] === '\\')) {
        current += input[i + 1]!;
        i += 1;
      } else if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      inToken = true;
    } else if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push(current);
        current = '';
        inToken = false;
      }
    } else {
      current += ch;
      inToken = true;
    }
  }
  if (quote) return null;
  if (inToken) tokens.push(current);
  return tokens;
}

const splitCsv = (raw: string): string[] => raw.split(',').map((s) => s.trim()).filter(Boolean);

function parseMaxImplArg(raw: string | undefined): number | null {
  if (!raw || !/^[1-9]\d*$/.test(raw)) return null;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : null;
}

/** Parses `/orch` and `/orchestrate` slash commands; returns `null` for all other chat inputs. */
export function parseOrchestratorSlashCommand(input: string): ParsedOrchestratorCommand | null {
  const trimmed = input.trim();
  if (!/^\/(?:queue)(?:\s|$)/i.test(trimmed)) return null;
  const tokens = tokenizeArgs(trimmed);
  if (!tokens) return { kind: 'error', error: `Unclosed quotation mark.\n\n${USAGE_HELP}` };

  const sub = (tokens[1] ?? 'status').toLowerCase();
  const rest = tokens.slice(2);

  if (sub === 'status') {
    let includeTerminal = false;
    let maxConcurrentImpl: number | undefined;
    for (let i = 0; i < rest.length; i += 1) {
      const tok = rest[i]!;
      if (tok === '--all') includeTerminal = true;
      else if (tok === '--max-impl') {
        const parsed = parseMaxImplArg(rest[i + 1]);
        if (parsed === null) {
          return { kind: 'error', error: '`--max-impl` requires an integer greater than zero.' };
        }
        maxConcurrentImpl = parsed;
        i += 1;
      } else return { kind: 'error', error: `Unknown option \`${tok}\`.\n\n${USAGE_HELP}` };
    }
    return { kind: 'status', includeTerminal, ...(maxConcurrentImpl !== undefined ? { maxConcurrentImpl } : {}) };
  }

  if (sub === 'submit') {
    const slug = rest[0]?.trim() ?? '';
    if (!slug || !SAFE_SLUG_RE.test(slug)) {
      return { kind: 'error', error: `\`submit\` requires a valid kebab-case \`<slug>\`.\n\n${USAGE_HELP}` };
    }
    let complexity: OrchestratorComplexity | undefined;
    let designGate: OrchestratorGateMode | undefined;
    let mergeGate: OrchestratorGateMode | undefined;
    let skipDesign = false;
    const scopeGlobs: string[] = [];
    const dependsOn: string[] = [];
    const reqWords: string[] = [];
    for (let i = 1; i < rest.length; i += 1) {
      const tok = rest[i]!;
      const next = rest[i + 1];
      if (tok === '--complexity') {
        if (next !== 'simple' && next !== 'standard' && next !== 'complex') {
          return { kind: 'error', error: '`--complexity` must be `simple` / `standard` / `complex`.' };
        }
        complexity = next;
        i += 1;
      } else if (tok === '--scope') {
        if (!next || next.startsWith('--')) return { kind: 'error', error: '`--scope` requires comma-separated paths or globs.' };
        scopeGlobs.push(...splitCsv(next));
        i += 1;
      } else if (tok === '--depends-on') {
        if (!next || next.startsWith('--')) return { kind: 'error', error: '`--depends-on` requires dependency slugs.' };
        dependsOn.push(...splitCsv(next));
        i += 1;
      } else if (tok === '--design-gate' || tok === '--merge-gate') {
        if (next !== 'auto' && next !== 'manual') {
          return { kind: 'error', error: `\`${tok}\` must be \`auto\` or \`manual\`.` };
        }
        if (tok === '--design-gate') designGate = next;
        else mergeGate = next;
        i += 1;
      } else if (tok === '--skip-design') {
        skipDesign = true;
      } else if (tok.startsWith('--')) {
        return { kind: 'error', error: `Unknown option \`${tok}\`.\n\n${USAGE_HELP}` };
      } else {
        reqWords.push(tok);
      }
    }
    const requestText = reqWords.join(' ').trim();
    if (!requestText) {
      return { kind: 'error', error: `\`submit\` requires a description of the task.\n\n${USAGE_HELP}` };
    }
    const title = requestText.length > 80 ? `${requestText.slice(0, 77)}...` : requestText;
    return {
      kind: 'submit',
      slug,
      title,
      requestText,
      scopeGlobs,
      dependsOn,
      ...(complexity ? { complexity } : {}),
      ...(designGate ? { designGate } : {}),
      ...(mergeGate ? { mergeGate } : {}),
      ...(skipDesign ? { skipDesign: true } : {}),
    };
  }

  if (sub === 'approve') {
    const target = rest[0]?.trim() ?? '';
    if (!target || rest.length > 1) {
      return { kind: 'error', error: 'Usage: `/queue approve <id-or-slug>`' };
    }
    return { kind: 'approve', target };
  }

  if (sub === 'retry') {
    const target = rest[0]?.trim() ?? '';
    if (!target || target.startsWith('--')) {
      return { kind: 'error', error: 'Usage: `/queue retry <id-or-slug> [--stage design|impl|merge]`' };
    }
    let stage: OrchestratorLane | undefined;
    for (let i = 1; i < rest.length; i += 1) {
      const tok = rest[i]!;
      if (tok === '--stage') {
        const val = rest[i + 1];
        if (val !== 'design' && val !== 'impl' && val !== 'merge') {
          return { kind: 'error', error: '`--stage` must be `design` / `impl` / `merge`.' };
        }
        stage = val;
        i += 1;
      } else {
        return { kind: 'error', error: `Unknown option \`${tok}\`.\n\n${USAGE_HELP}` };
      }
    }
    return { kind: 'retry', target, ...(stage ? { stage } : {}) };
  }

  if (sub === 'cancel') {
    const target = rest[0]?.trim() ?? '';
    if (!target) return { kind: 'error', error: 'Usage: `/queue cancel <id-or-slug> [reason...]`' };
    const reason = rest.slice(1).join(' ').trim();
    return { kind: 'cancel', target, ...(reason ? { reason } : {}) };
  }

  if (sub === 'run') {
    let seenOnce = false;
    let seenDrain = false;
    let skipMerge = false;
    let serial = false;
    let maxConcurrentImpl: number | undefined;
    for (let i = 0; i < rest.length; i += 1) {
      const tok = rest[i]!;
      if (tok === '--once') seenOnce = true;
      else if (tok === '--process-queue' || tok === '--drain') seenDrain = true;
      else if (tok === '--no-merge') skipMerge = true;
      else if (tok === '--serial') serial = true;
      else if (tok === '--max-impl') {
        const parsed = parseMaxImplArg(rest[i + 1]);
        if (parsed === null) {
          return { kind: 'error', error: '`--max-impl` requires an integer greater than zero.' };
        }
        maxConcurrentImpl = parsed;
        i += 1;
      } else return { kind: 'error', error: `Unknown option \`${tok}\`.\n\n${USAGE_HELP}` };
    }
    if (seenOnce && seenDrain) {
      return { kind: 'error', error: '`--once` and `--process-queue` / `--drain` cannot be combined.' };
    }
    return {
      kind: 'run',
      mode: seenDrain ? 'process-queue' : 'once',
      skipMerge,
      ...(serial ? { serial: true } : {}),
      ...(maxConcurrentImpl !== undefined ? { maxConcurrentImpl } : {}),
    };
  }

  if (sub === 'reconcile') {
    let staleAfterMs: number | undefined;
    let deadOnly = false;
    let autoRetry = false;
    for (let i = 0; i < rest.length; i += 1) {
      const tok = rest[i]!;
      if (tok === '--stale-ms') {
        const raw = rest[i + 1];
        if (!raw || !/^\d+$/.test(raw)) {
          return { kind: 'error', error: '`--stale-ms` requires a nonnegative integer.' };
        }
        staleAfterMs = Number(raw);
        i += 1;
      } else if (tok === '--dead-only') {
        deadOnly = true;
      } else if (tok === '--auto-retry') {
        autoRetry = true;
      } else {
        return { kind: 'error', error: `Unknown option \`${tok}\`.\n\n${USAGE_HELP}` };
      }
    }
    return {
      kind: 'reconcile',
      ...(staleAfterMs !== undefined ? { staleAfterMs } : {}),
      ...(deadOnly ? { deadOnly: true } : {}),
      ...(autoRetry ? { autoRetry: true } : {}),
    };
  }

  return { kind: 'error', error: `Unknown subcommand \`${sub}\`.\n\n${USAGE_HELP}` };
}

/** Builds safe argv for `crucible queue <subcommand> ... --json`. */
export function buildOrchestratorCliArgs(cmd: ExecutableOrchestratorCommand, opts?: { chatId?: string | undefined }): string[] {
  if (cmd.kind === 'status') {
    return [
      'queue', 'status',
      ...(cmd.includeTerminal ? ['--all'] : []),
      ...(cmd.serial ? ['--serial'] : []),
      ...(cmd.maxConcurrentImpl !== undefined ? ['--max-impl', String(cmd.maxConcurrentImpl)] : []),
      ...(cmd.chatId?.trim() ? ['--chat-id', cmd.chatId.trim()] : []),
      '--json',
    ];
  }
  if (cmd.kind === 'submit') {
    return [
      'queue', 'submit',
      '--slug', cmd.slug,
      '--title', cmd.title,
      '--request', cmd.requestText,
      ...(cmd.complexity ? ['--complexity', cmd.complexity] : []),
      ...(cmd.scopeGlobs.length > 0 ? ['--scope', cmd.scopeGlobs.join(',')] : []),
      ...(cmd.dependsOn.length > 0 ? ['--depends-on', cmd.dependsOn.join(',')] : []),
      ...(cmd.designGate ? ['--design-gate', cmd.designGate] : []),
      ...(cmd.mergeGate ? ['--merge-gate', cmd.mergeGate] : []),
      ...(cmd.skipDesign ? ['--skip-design'] : []),
      ...(opts?.chatId ? ['--chat-id', opts.chatId] : []),
      '--json',
    ];
  }
  if (cmd.kind === 'approve') return ['queue', 'approve', cmd.target, '--json'];
  if (cmd.kind === 'retry') {
    return ['queue', 'retry', cmd.target, ...(cmd.stage ? ['--stage', cmd.stage] : []), '--json'];
  }
  if (cmd.kind === 'cancel') {
    return ['queue', 'cancel', cmd.target, ...(cmd.reason ? ['--reason', cmd.reason] : []), '--json'];
  }
  if (cmd.kind === 'run') {
    return [
      'queue', 'run',
      cmd.mode === 'process-queue' ? '--process-queue' : '--once',
      ...(cmd.skipMerge ? ['--no-merge'] : []),
      ...(cmd.serial ? ['--serial'] : []),
      ...(cmd.maxConcurrentImpl !== undefined ? ['--max-impl', String(cmd.maxConcurrentImpl)] : []),
      '--json',
    ];
  }
  return [
    'queue', 'reconcile',
    ...(cmd.staleAfterMs !== undefined ? ['--stale-ms', String(cmd.staleAfterMs)] : []),
    ...(cmd.deadOnly ? ['--dead-only'] : []),
    ...(cmd.autoRetry ? ['--auto-retry'] : []),
    '--json',
  ];
}

const defaultExecRunner: OrchestratorExecRunner = (command, args, opts) => new Promise((resolve, reject) => {
  execFile(command, [...args], { ...opts, encoding: 'utf8' }, (err, stdout, stderr) => {
    if (err) {
      const wrapped = err as Error & { stdout?: string; stderr?: string; code?: number | string };
      wrapped.stdout = stdout ?? '';
      wrapped.stderr = stderr ?? '';
      reject(wrapped);
      return;
    }
    resolve({ stdout: stdout ?? '', stderr: stderr ?? '' });
  });
});

function parseJsonPayload(raw: string): unknown {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error('Orchestrator CLI returned empty output.');
  try {
    return JSON.parse(trimmed);
  } catch {
    throw new Error(`Orchestrator CLI returned invalid JSON: ${trimmed.slice(0, 200)}`);
  }
}

/** Executes `crucible queue ... --json` without acquiring any chat-side repository lock. */
export async function runOrchestratorCliCommand<T = unknown>(params: RunOrchestratorCliParams): Promise<T> {
  const cliArgs = buildOrchestratorCliArgs(params.command, { chatId: params.chatId });
  const resolved = resolveNodeCliArgs(cliArgs, params.cliPath, params.env);
  const { cmd, cmdArgs: args } = resolveWindowsSafeSpawn(resolved.command, resolved.args, resolved.env);
  const runner = params.execRunner ?? defaultExecRunner;

  try {
    const { stdout } = await runner(cmd, args, {
      cwd: params.repoRoot,
      env: resolved.env,
      windowsHide: true,
      maxBuffer: MAX_EXEC_BUFFER,
    });
    return parseJsonPayload(stdout) as T;
  } catch (err: unknown) {
    const e = err as { stdout?: string; stderr?: string; code?: number | string; message?: string };
    // `queue run --json` exits with code 1 when any worker failed, while still emitting valid JSON.
    if (params.command.kind === 'run' && typeof e?.stdout === 'string' && e.stdout.trim().startsWith('{')) {
      try {
        const parsed = JSON.parse(e.stdout.trim()) as Record<string, unknown>;
        if (typeof parsed['ticksExecuted'] === 'number') return parsed as T;
      } catch { /* fall through to error */ }
    }
    const detail = (e?.stderr?.trim() || e?.stdout?.trim() || e?.message || String(err)).slice(0, 500);
    const codePart = e?.code !== undefined ? ` (exit ${e.code})` : '';
    throw new Error(`Orchestrator CLI failed${codePart}: ${detail}`);
  }
}

/** Formats an orchestrator snapshot into concise Japanese Markdown for Crucible Chat. */
export function formatOrchestratorStatusMarkdown(snapshot: OrchestratorSnapshotView): string {
  const counts = snapshot.plan?.activeCounts ?? { design: 0, impl: 0, merge: 0 };
  const items = Array.isArray(snapshot.items) ? snapshot.items : [];
  const deferred = Array.isArray(snapshot.plan?.deferred) ? snapshot.plan.deferred : [];
  const awaiting = items.filter((i) => i.stage === 'AWAITING_DESIGN_APPROVAL' || i.stage === 'AWAITING_MERGE_APPROVAL');
  const blocked = items.filter((i) => i.stage === 'BLOCKED' || i.stage === 'VERIFY_FAILED');

  const lines: string[] = [
    '### 🎛️ Coordinator Task Queue',
    `- **Active lanes:** Design \`${counts.design}\` / Impl \`${counts.impl}\` / Merge \`${counts.merge}\` | **Items:** ${items.length} (awaiting approval: ${awaiting.length} / failed or blocked: ${blocked.length})`,
  ];
  if (awaiting.length > 0) {
    lines.push(`- **Awaiting approval:** ${awaiting.map((i) => `\`${i.slug}\` (${i.stage})`).join(', ')} → \`/queue approve <slug>\``);
  }
  if (items.length === 0) {
    lines.push('- No active items. Use `/queue submit <slug> <requirements...>` to submit one.');
  } else {
    lines.push('', '**Items:**');
    for (const item of items) {
      const scope = item.scopeGlobs.length > 0 ? ` | scope: \`${item.scopeGlobs.join(', ')}\`` : '';
      const chat = item.sourceChatId ? ` | chat: \`${item.sourceChatId}\`` : '';
      const reason = item.blockedReason ? ` — ${item.blockedReason}` : '';
      lines.push(`- \`${item.slug}\` **${item.stage}** (${item.complexity})${scope}${chat}${reason}`);
    }
  }
  if (deferred.length > 0) {
    lines.push('', '**Deferred dispatches:**');
    for (const d of deferred) {
      const extra = d.details?.length ? ` (${d.details.join('; ')})` : '';
      lines.push(`- \`${d.lane}:${d.slug}\` — \`${d.reason}\`${extra}`);
    }
  }
  return lines.join('\n');
}

/** Formats an orchestrator mutating/execution action response into concise Japanese Markdown. */
export function formatOrchestratorActionMarkdown(
  action: Exclude<ExecutableOrchestratorCommand['kind'], 'status'>,
  payload: unknown,
): string {
  if (action === 'submit') {
    const item = payload as OrchestratorItemView;
    const gates = item.gatePolicy ? ` (gates: ${item.gatePolicy.designApproval}/${item.gatePolicy.mergeApproval})` : '';
    return `✅ Queued: \`${item.slug}\` (\`${item.id}\`) — **${item.stage}** / \`${item.complexity}\`${gates}`;
  }
  if (action === 'approve') {
    const item = payload as OrchestratorItemView;
    return `✅ Gate approved: \`${item.slug}\` → **${item.stage}**`;
  }
  if (action === 'retry') {
    const item = payload as OrchestratorItemView;
    return `🔄 Requeued: \`${item.slug}\` → **${item.stage}**`;
  }
  if (action === 'cancel') {
    const res = payload as OrchestratorCancelResultView;
    const cancelledCount = res.cancelledSessions?.length ?? 0;
    return `🛑 Canceled: \`${res.item.slug}\` → **${res.item.stage}** (sessions stopped: ${cancelledCount})`;
  }
  if (action === 'reconcile') {
    const res = payload as OrchestratorReconcileResultView;
    const count = res.reconciled?.length ?? 0;
    if (count === 0) return '🧹 No stale sessions found (0 reclaimed).';
    const detail = res.reconciled.map((r) => `\`${r.item.slug}\` (${r.session.lane} → ${r.item.stage})`).join(', ');
    return `🧹 Reclaimed ${count} stale sessions: ${detail}`;
  }
  const res = payload as OrchestratorRunResultView;
  const lines = [
    `▶ Queue run complete (\`${res.mode}\`): ticks=${res.ticksExecuted} / completed=${res.completed.length} / failed=${res.failed.length}${res.stoppedByLimit ? ' (limit reached)' : ''}`,
  ];
  for (const c of res.completed) lines.push(`- ✅ \`${c.lane}:${c.item.slug}\` → **${c.item.stage}**`);
  for (const f of res.failed) lines.push(`- ❌ \`${f.lane}:${f.item.slug}\` → **${f.item.stage}**${f.error ? `: ${f.error}` : ''}`);
  return lines.join('\n');
}

/** Executes a parsed `/orch` command and returns formatted Japanese Markdown for Crucible Chat. */
export async function executeOrchestratorSlashCommand(params: RunOrchestratorCliParams): Promise<string> {
  const payload = await runOrchestratorCliCommand(params);
  if (params.command.kind === 'status') {
    return formatOrchestratorStatusMarkdown(payload as OrchestratorSnapshotView);
  }
  return formatOrchestratorActionMarkdown(params.command.kind, payload);
}
