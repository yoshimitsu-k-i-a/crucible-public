import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  runOrchestratorCliCommand,
  type ExecutionTelemetryView,
  type OrchestratorDeferredView,
  type OrchestratorItemView,
  type OrchestratorLane,
  type OrchestratorReconcileResultView,
  type OrchestratorRunResultView,
  type OrchestratorSnapshotView,
  type OrchestratorTriageOutcomeView,
  type PendingHumanDecisionView,
  type RunOrchestratorCliParams,
} from './orchestrator-bridge.js';
import { renderMermaidSvg } from '../shared/mermaid.js';
import { watchRuntimeDatabase } from '../shared/project-paths.js';

export interface OrchestratorQueueStateView {
  enabled: boolean;
  draining: boolean;
  updatedAt: string | null;
  activeCounts: { design: number; impl: number; review?: number | undefined; merge: number };
  activeSessions?: Array<{ id: string; itemId: string; slug?: string | undefined; lane: OrchestratorLane; status: string }> | undefined;
  items: OrchestratorItemView[];
  launchableItemIds: string[];
  deferred: OrchestratorDeferredView[];
  pendingHumanDecisions?: PendingHumanDecisionView[] | undefined;
  telemetry?: ExecutionTelemetryView | undefined;
  lastError?: string | undefined;
}

export interface OrchestratorItemNotification {
  itemId: string;
  slug: string;
  stage: string;
  lane: OrchestratorLane;
  sourceChatId?: string | null | undefined;
  status: 'done' | 'error';
  markdown: string;
  notificationBody: string;
  cleanupSessionId?: string;
  recovered?: boolean;
}

export type OrchestratorAutoDrainCliFn = <T = unknown>(params: RunOrchestratorCliParams) => Promise<T>;

export interface OrchestratorAutoDrainOptions {
  decisionState?: import('../shared/vscode-api.js').ExtensionContext['workspaceState'];
  getRepoRoot: () => string | undefined;
  getCliPath: () => string | undefined;
  isEnabled: () => boolean;
  getMaxConcurrentImpl?: (() => number) | undefined;
  getActiveChatId?: (() => string | undefined) | undefined;
  runCliFn?: OrchestratorAutoDrainCliFn | undefined;
  getDbFingerprint?: ((repoRoot: string) => string | null) | undefined;
  idlePollMs?: number | undefined;
  activePollMs?: number | undefined;
  maxConsecutiveErrors?: number | undefined;
  errorRetryDelayMs?: number | undefined;
  reconcileOnStart?: boolean | undefined;
  runMode?: 'once' | 'process-queue' | undefined;
  onStateChange: (state: OrchestratorQueueStateView) => void;
  onItemNotification: (event: OrchestratorItemNotification) => void;
}

const DEFAULT_IDLE_POLL_MS = 8000;
const DEFAULT_ACTIVE_POLL_MS = 3000;
const DEFAULT_MAX_CONCURRENT_IMPL = 0;
const DEFAULT_MAX_CONSECUTIVE_ERRORS = 3;
const DEFAULT_ERROR_RETRY_DELAY_MS = 250;
const DEAD_CHECK_THROTTLE_MS = 30_000;

function itemStageNotificationKey(item: Pick<OrchestratorItemView, 'id' | 'stage' | 'updatedAt' | 'blockedReason'>): string {
  if (item.stage === 'BLOCKED' || item.stage === 'VERIFY_FAILED') {
    return `${item.id}:${item.stage}:${item.updatedAt ?? ''}:${(item.blockedReason ?? '').slice(0, 80)}`;
  }
  return `${item.id}:${item.stage}`;
}

function formatErrorMessage(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  return msg.trim() || 'Unknown orchestrator error';
}

/**
 * Reads a lightweight stat-based fingerprint for `.crucible-runtime/crucible.db`
 * and its optional `-wal` file without spawning any child process.
 */
export function readOrchestratorDbFingerprint(repoRoot: string): string | null {
  try {
    const runtimeDir = path.join(repoRoot, '.crucible-runtime');
    const dbStat = fs.statSync(path.join(runtimeDir, 'crucible.db'));
    let walPart = 'none';
    try {
      const walStat = fs.statSync(path.join(runtimeDir, 'crucible.db-wal'));
      walPart = `${walStat.mtimeMs}:${walStat.size}`;
    } catch {
      /* WAL file may not exist when checkpointed or not in WAL mode */
    }
    return `${dbStat.mtimeMs}:${dbStat.size}|${walPart}`;
  } catch {
    return null;
  }
}

export function buildCompletedNotification(
  lane: OrchestratorLane,
  item: OrchestratorItemView | Pick<OrchestratorItemView, 'id' | 'slug' | 'stage' | 'sourceChatId' | 'targetBranch' | 'blockedReason' | 'integrationBatchId'>,
): OrchestratorItemNotification | null {
  const base = {
    itemId: item.id,
    slug: item.slug,
    stage: item.stage,
    lane,
    ...(item.sourceChatId !== undefined ? { sourceChatId: item.sourceChatId } : {}),
  };
  if (scopeHeld(item)) {
    return { ...base, stage: 'AWAITING_HUMAN_APPROVAL', status: 'done',
      markdown: '⏸ Awaiting write scope review · ' + item.slug + '. Request a scope change in the original chat and review the target files.',
      notificationBody: 'Awaiting write scope review · ' + item.slug,
    };
  }
  if (item.stage === 'STAGED') {
    return {
      ...base,
      status: 'done',
      markdown: `📦 Added to the staging worktree: \`${item.slug}\` — Once all workers finish, Crucible will run integration tests and a full review before merging into the dedicated worktree.`,
      notificationBody: `Added to staging: ${item.slug} — Integration tests and a full review will run after all workers finish.`,
    };
  }
  if (item.stage === 'MERGED') {
    if (item.integrationBatchId) return null; // Wait for the promotion snapshot.
    if (item.targetBranch) {
      return {
        ...base,
        status: 'done',
        markdown: `✅ Merged into the dedicated worktree: \`${item.slug}\` — Select Open Worktree to review, then merge into \`main\` when ready.`,
        notificationBody: `Merged into the dedicated worktree: ${item.slug} — Review the changes, then select Merge into main.`,
      };
    }
    return {
      ...base,
      status: 'done',
      markdown: `✅ Automatic run complete (merged): \`${item.slug}\` — Merged into \`main\`.`,
      notificationBody: `Automatic run complete (merged): ${item.slug} — Merged into main.`,
    };
  }
  if (item.stage === 'AWAITING_MERGE_APPROVAL') {
    if (item.slug.startsWith('chat-')) {
      return {
        ...base,
        status: 'done',
        markdown: `⏸ Awaiting worktree review: \`${item.slug}\` — Implementation and checks are complete. Select Open Worktree to review, then merge into \`main\` or request changes in this chat.`,
        notificationBody: `Awaiting worktree review: ${item.slug} — Select Open Worktree to review, then merge into main or request changes.`,
      };
    }
    const reasonText = item.blockedReason?.trim() ?? '';
    if (integrationHeld(item)) {
      return {
        ...base,
        status: 'done',
        markdown: `⏸ Integration paused due to uncommitted worktree changes: \`${item.slug}\` — ${reasonText}. Review the restore diff for one tracked file under Elevation Request in the original chat. To keep changes, commit or stash them.`,
        notificationBody: `Integration paused (uncommitted changes): ${item.slug} — Commit or stash changes to resume integration.`,
      };
    }
    return {
      ...base,
      status: 'done',
      markdown: `⏸ Tier 3 approval required: \`${item.slug}\` — Automatic merge paused for a protected area or human decision. Review and run \`/queue approve ${item.slug}\` to approve.`,
      notificationBody: `Tier 3 approval required: ${item.slug} — Run /queue approve ${item.slug} to approve.`,
    };
  }
  if (item.stage === 'AWAITING_DESIGN_APPROVAL') {
    return {
      ...base,
      status: 'done',
      markdown: `⏸ Design approval required: \`${item.slug}\` — Run \`/queue approve ${item.slug}\` to start implementation.`,
      notificationBody: `Design approval required: ${item.slug} — Run /queue approve ${item.slug} to start implementation.`,
    };
  }
  return null;
}

function truncateNoticeText(text: string, maxLen: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxLen) return trimmed;
  return `${trimmed.slice(0, maxLen)}...`;
}

function inferLaneFromStage(stage: string | undefined): OrchestratorLane {
  if (stage === 'MERGE_QUEUED' || stage === 'MERGING' || stage === 'STAGED' || stage === 'STAGING') return 'merge';
  if (stage === 'REVIEW_QUEUED' || stage === 'REVIEWING') return 'review';
  if (stage === 'DESIGN_QUEUED' || stage === 'DESIGNING') return 'design';
  return 'impl';
}

function buildAutoTriageResolvedNotification(
  triage: OrchestratorTriageOutcomeView,
  item?: OrchestratorItemView | undefined,
): OrchestratorItemNotification {
  const stage = item?.stage ?? 'IMPL_QUEUED';
  const lane = inferLaneFromStage(item?.stage);
  const detail = truncateNoticeText(triage.summary, 200);
  const shortDetail = truncateNoticeText(triage.summary, 120);
  return {
    itemId: item?.id ?? `triage:${triage.triggerId || triage.workOrderId}:${triage.attempt}`,
    slug: triage.workOrderId,
    stage,
    lane,
    ...(item?.sourceChatId !== undefined ? { sourceChatId: item.sourceChatId } : {}),
    status: 'done',
    markdown: `🧭 The coordinator approved a retry for \`${triage.workOrderId}\` and started the next fix attempt${detail ? ` — ${detail}` : ''}.`,
    notificationBody: `The coordinator resumed ${triage.workOrderId} automatically${shortDetail ? ` — ${shortDetail}` : ''}`,
  };
}

function buildFailedNotification(
  lane: OrchestratorLane,
  item: OrchestratorItemView,
  error?: string | undefined,
): OrchestratorItemNotification {
  const rawErr = (error ?? item.blockedReason ?? '').trim();
  const errorDetail = rawErr ? `: ${rawErr}` : '';
  const label = item.stage === 'BLOCKED' ? 'awaiting coordinator or human review' : 'stopped';
  const hint = item.stage === 'BLOCKED'
    ? 'Review the coordinator ruling or human decision, then use`/queue retry ' + item.slug + '` to retry.'
    : 'After review and fixes, use `/queue retry ' + item.slug + '` to retry.';
  return {
    itemId: item.id,
    slug: item.slug,
    stage: item.stage,
    lane,
    ...(item.sourceChatId !== undefined ? { sourceChatId: item.sourceChatId } : {}),
    status: 'error',
    markdown: `❌ Automatic run ${label}: \`${item.slug}\` (**${item.stage}**)${errorDetail} — ${hint}`,
    notificationBody: `Automatic run ${label}: ${item.slug} (${item.stage})${errorDetail}`,
  };
}

function formatHumanDecisionReasonLabel(reason: string): string {
  switch (reason) {
    case 'batch_integration_non_convergence':
      return 'Batch integration failed to converge';
    case 'death_spiral_detected':
      return 'Repeated failures triggered a stop';
    case 'orchestrator_non_convergence':
      return 'Automatic triage limit reached';
    case 'scope_boundary_change':
      return 'Scope or boundary change';
    case 'contract_change':
      return 'External contract change';
    default:
      return reason;
  }
}

function buildHumanDecisionNotification(
  req: PendingHumanDecisionView,
  resolvedSourceChatId: string | null,
): OrchestratorItemNotification {
  const reasonLabel = formatHumanDecisionReasonLabel(req.reason);
  const headingReason = reasonLabel === req.reason ? `**${req.reason}**` : `**${reasonLabel}** / \`${req.reason}\``;
  const lines = [
    `🛑 Human decision required: \`${req.workOrderId}\` (${headingReason})`,
    req.summary,
  ];
  if (req.affectedWorkOrders.length > 1) {
    lines.push(`**Affected tasks:** ${req.affectedWorkOrders.map((s) => `\`${s}\``).join(', ')}`);
  }
  if (req.options.length > 0) {
    lines.push('');
    lines.push('**Options:**');
    for (const opt of req.options) {
      lines.push(`- ${opt}`);
    }
  }
  lines.push('');
  const answerHint = resolvedSourceChatId
    ? 'Select Respond to Request at the top of the original chat.'
    : 'Choose Crucible: Respond to PdM Decision Request from the Command Palette.';
  lines.push(`${answerHint} Request ID: \`${req.id}\``);
  const summaryShort = req.summary.length > 140 ? `${req.summary.slice(0, 140)}...` : req.summary;
  return {
    itemId: req.id,
    slug: req.workOrderId,
    stage: 'AWAITING_HUMAN_APPROVAL',
    lane: 'merge',
    ...(resolvedSourceChatId ? { sourceChatId: resolvedSourceChatId } : {}),
    status: 'error',
    markdown: lines.join('\n'),
    notificationBody: `Human decision required: ${req.workOrderId} (${reasonLabel}) — ${summaryShort} ${answerHint}`,
  };
}

function scopeHeld(item: Pick<OrchestratorItemView, 'stage' | 'blockedReason'>): boolean {
  return ['BLOCKED', 'VERIFY_FAILED', 'AWAITING_MERGE_APPROVAL', 'AWAITING_HUMAN_APPROVAL'].includes(item.stage) &&
    /domain write scope|write-scope|scope boundary/i.test(item.blockedReason ?? '');
}

function integrationHeld(item: Pick<OrchestratorItemView, 'stage' | 'blockedReason'>): boolean {
  return item.stage === 'AWAITING_MERGE_APPROVAL' && /uncommitted changes|dirty|未コミット/i.test(item.blockedReason ?? '');
}

// Only follow unsatisfied edges reported by the scheduler. A paused upstream
// task alone never proves a cycle.
export function classifyDeferred(rows: OrchestratorDeferredView[]): OrchestratorDeferredView[] {
  const edges = new Map(rows.filter(r => r.reason === 'dependency_unmet').map(r =>
    [r.slug, (r.details ?? []).map(d => d.split(':')[0]!)]));
  return rows.map(row => {
    if (row.reason !== 'dependency_unmet') return row;
    const todo = [...(edges.get(row.slug) ?? [])];
    const seen = new Set<string>();
    while (todo.length) {
      const next = todo.pop()!;
      if (next === row.slug) return { ...row, reason: 'dependency_cycle' };
      if (seen.has(next)) continue;
      seen.add(next);
      todo.push(...(edges.get(next) ?? []));
    }
    return row.details?.some(d => d.endsWith(':MISSING')) ? { ...row, reason: 'dependency_missing' } : row;
  });
}

function buildDeadlockWatchdogNotification(
  chatId: string | null,
  group: { blocked: OrchestratorItemView[]; deferred: OrchestratorDeferredView[]; staged: OrchestratorItemView[] },
): OrchestratorItemNotification {
  const primarySlug = group.blocked[0]?.slug ?? group.deferred[0]?.slug ?? group.staged[0]?.slug ?? 'queue';
  const totalCount = group.blocked.length + group.deferred.length + group.staged.length;
  const cycle = group.deferred.some(d => d.reason === 'dependency_cycle');
  const title = cycle ? 'Circular dependency (deadlock)' : 'Automatic run stalled';
  const lines = ['⚠️ ' + title];
  if (group.blocked.length > 0) {
    lines.push(`- **Blocked or failed (${group.blocked.length}):** ${group.blocked.map((i) => `\`${i.slug}\` (${i.stage}${i.blockedReason ? `: ${i.blockedReason.slice(0, 80)}` : ''})`).join(', ')}`);
  }
  if (group.deferred.length > 0) {
    lines.push(`- **Waiting or on hold (${group.deferred.length}):** ${group.deferred.map((d) => `\`${d.slug}\` (${d.reason === "dependency_cycle" ? "Circular dependency" : d.reason === "dependency_missing" ? "Missing prerequisite" : d.reason})`).join(', ')}`);
  }
  if (group.staged.length > 0) {
    lines.push(`- **Stuck in staging (${group.staged.length}):** ${group.staged.map((i) => `\`${i.slug}\``).join(', ')}`);
  }
  lines.push(cycle ? 'Review task prerequisites and remove the cycle.' : 'Check the execution flow for reasons.');
  return {
    itemId: `deadlock:${chatId ?? 'workspace'}`,
    slug: primarySlug,
    stage: cycle ? 'DEADLOCK' : 'STALLED',
    lane: 'impl',
    ...(chatId ? { sourceChatId: chatId } : {}),
    status: 'error',
    markdown: lines.join('\n'),
    notificationBody: `${title} (${totalCount}) · First: ${primarySlug}`,
  };
}

/** Background single-flight Orchestrator auto-drain controller for the VS Code extension host. */
export class OrchestratorAutoDrainController {
  private readonly usesDefaultCli: boolean;
  private readonly usesDbFingerprint: boolean;
  private readonly reconcileOnStart: boolean;
  private readonly runMode: 'once' | 'process-queue';
  private readonly dbFingerprintFn: (repoRoot: string) => string | null;
  private readonly cliFn: OrchestratorAutoDrainCliFn;
  private readonly idlePollMs: number;
  private readonly activePollMs: number;
  private readonly maxConsecutiveErrors: number;
  private readonly errorRetryDelayMs: number;

  private started = false;
  private disposed = false;
  private polling = false;
  private draining = false;
  private pendingNudge = false;
  private circuitOpen = false;
  private lastSnapshotStateKey: string | null = null;
  private circuitOpenedSnapshotSig: string | null = null;
  private consecutiveErrors = 0;
  private pollTimer: ReturnType<typeof setTimeout> | undefined;
  private viewVisible = false;
  private viewWatcher: fs.FSWatcher | undefined;
  private viewRoot: string | undefined;
  private viewTimer: ReturnType<typeof setTimeout> | undefined;
  private viewDirty = false;
  private viewRevision = 0;
  private activePollPromise: Promise<OrchestratorSnapshotView | null> | null = null;
  private lastEmittedSig = '';
  private hasRunStartupReconcile = false;
  private lastDeadCheckAt = 0;
  private lastDbFingerprint: string | null = null;
  private lastActiveChatId: string | undefined;
  private readonly notifiedHumanDecisionIds = new Set<string>();
  private readonly notifiedItemStageKeys = new Set<string>();
  private readonly notifiedTriageResolvedKeys = new Set<string>();
  private readonly lastDeadlockSigByChat = new Map<string, string>();

  private state: OrchestratorQueueStateView;

  constructor(private readonly options: OrchestratorAutoDrainOptions) {
    this.usesDefaultCli = options.runCliFn === undefined;
    this.usesDbFingerprint = options.getDbFingerprint !== undefined || this.usesDefaultCli;
    this.reconcileOnStart = options.reconcileOnStart ?? this.usesDefaultCli;
    this.runMode = options.runMode ?? 'once';
    this.dbFingerprintFn = options.getDbFingerprint ?? readOrchestratorDbFingerprint;
    this.cliFn = options.runCliFn ?? runOrchestratorCliCommand;
    this.idlePollMs = Math.max(50, options.idlePollMs ?? DEFAULT_IDLE_POLL_MS);
    this.activePollMs = Math.max(20, options.activePollMs ?? DEFAULT_ACTIVE_POLL_MS);
    this.maxConsecutiveErrors = Math.max(1, options.maxConsecutiveErrors ?? DEFAULT_MAX_CONSECUTIVE_ERRORS);
    this.errorRetryDelayMs = Math.max(0, options.errorRetryDelayMs ?? DEFAULT_ERROR_RETRY_DELAY_MS);
    this.state = {
      enabled: this.safeIsEnabled(),
      draining: false,
      updatedAt: null,
      activeCounts: { design: 0, impl: 0, merge: 0 },
      items: [],
      launchableItemIds: [],
      deferred: [],
    };
    this.lastEmittedSig = this.computeSignature(this.state);
  }

  start(): void {
    if (this.disposed || this.started) return;
    this.started = true;
    void this.pollOnce(true);
  }

  setViewVisible(visible: boolean): void {
    if (this.disposed || this.viewVisible === visible) return;
    this.viewVisible = visible;
    this.viewRevision++;
    this.updateViewWatcher();
    if (visible && this.started) this.invalidateView();
  }

  private updateViewWatcher(): void {
    const root = this.viewVisible ? this.options.getRepoRoot() : undefined;
    if (root && root === this.viewRoot && this.viewWatcher) return;
    this.viewWatcher?.close();
    clearTimeout(this.viewTimer);
    this.viewTimer = undefined;
    this.viewDirty = false;
    this.viewRoot = root;
    const watcher = root ? watchRuntimeDatabase(root, () => {
      if (watcher === this.viewWatcher) this.invalidateView();
    }) : undefined;
    this.viewWatcher = watcher;
    watcher?.once('close', () => {
      if (watcher === this.viewWatcher) this.viewWatcher = undefined;
    });
  }

  // Never nudge the scheduler for a filesystem event. The ordinary poll keeps
  // its deadline, dispatch rights, error budget and fingerprint.
  private invalidateView(): void {
    if (!this.viewVisible || this.disposed || this.viewTimer) return;
    if (this.polling) { this.viewDirty = true; return; }
    this.viewTimer = setTimeout(async () => {
      this.viewTimer = undefined;
      if (this.polling) { this.viewDirty = true; return; }
      await this.executeStatusPoll(true);
      if (!this.disposed && this.pendingNudge && !this.polling) {
        this.pendingNudge = false;
        void this.pollOnce(true);
      }
    }, 150);
    this.viewTimer.unref?.();
  }

  nudge(): void {
    if (this.disposed) return;
    this.circuitOpen = false;
    this.circuitOpenedSnapshotSig = null;
    if (!this.draining) {
      this.consecutiveErrors = 0;
    }
    this.clearPollTimer();
    if (this.polling) {
      this.pendingNudge = true;
      return;
    }
    void this.pollOnce(true);
  }

  getState(): OrchestratorQueueStateView {
    const enabled = this.safeIsEnabled();
    return {
      enabled,
      draining: this.state.draining,
      updatedAt: this.state.updatedAt,
      activeCounts: { ...this.state.activeCounts },
      ...(this.state.activeSessions !== undefined ? { activeSessions: [...this.state.activeSessions] } : {}),
      items: this.state.items.map(item => {
        if (scopeHeld(item)) return { ...item, stage: 'AWAITING_HUMAN_APPROVAL' };
        if (integrationHeld(item)) return { ...item, stage: 'INTEGRATION_HELD' };
        if (item.stage === 'IMPLEMENTING' && this.state.telemetry?.verifiedImplementations?.includes(item.slug)
          && !this.state.telemetry.activeBallHolders.some(h => h.workOrderId === item.slug)) {
          return { ...item, stage: 'POST_VERIFY' };
        }
        const wait = this.state.deferred.find(d => d.itemId === item.id);
        return wait?.reason === 'dependency_unmet' ? { ...item, stage: 'DEPENDENCY_WAIT' } : item;
      }),
      launchableItemIds: [...this.state.launchableItemIds],
      deferred: [...this.state.deferred],
      ...(this.state.pendingHumanDecisions !== undefined ? { pendingHumanDecisions: [...this.state.pendingHumanDecisions] } : {}),
      ...(this.state.telemetry !== undefined ? { telemetry: this.state.telemetry } : {}),
      ...(this.state.lastError !== undefined ? { lastError: this.state.lastError } : {}),
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.setViewVisible(false);
    this.disposed = true;
    this.started = false;
    this.pendingNudge = false;
    this.clearPollTimer();
  }

  private safeIsEnabled(): boolean {
    try {
      return Boolean(this.options.isEnabled());
    } catch {
      return false;
    }
  }

  private resolveMaxConcurrentImpl(): number {
    try {
      const raw = this.options.getMaxConcurrentImpl?.();
      if (typeof raw !== 'number' || !Number.isFinite(raw)) return DEFAULT_MAX_CONCURRENT_IMPL;
      if (raw <= 0) return 0;
      return Math.trunc(raw);
    } catch {
      return DEFAULT_MAX_CONCURRENT_IMPL;
    }
  }

  private buildDispatchLimitFlags(): { serial: true } | { maxConcurrentImpl: number } | Record<string, never> {
    const maxImpl = this.resolveMaxConcurrentImpl();
    if (maxImpl === 0) return {};
    return maxImpl === 1 ? { serial: true } : { maxConcurrentImpl: maxImpl };
  }

  private readDbFingerprint(repoRoot: string | undefined): string | null {
    if (!repoRoot) return null;
    try {
      return this.dbFingerprintFn(repoRoot);
    } catch {
      return null;
    }
  }

  private canRunCli(repoRoot: string | undefined): repoRoot is string {
    if (!repoRoot) return false;
    if (!this.usesDefaultCli) return true;
    try {
      return fs.existsSync(path.join(repoRoot, '.crucible-runtime', 'crucible.db'));
    } catch {
      return false;
    }
  }

  private getCliPath(): string | undefined {
    try {
      const raw = this.options.getCliPath();
      const trimmed = typeof raw === 'string' ? raw.trim() : '';
      return trimmed || undefined;
    } catch {
      return undefined;
    }
  }

  private clearPollTimer(): void {
    if (this.pollTimer !== undefined) {
      clearTimeout(this.pollTimer);
      this.pollTimer = undefined;
    }
  }

  private scheduleNextPoll(): void {
    if (this.disposed || !this.started) return;
    this.clearPollTimer();
    const delayMs = this.draining ? this.activePollMs : this.idlePollMs;
    const timer = setTimeout(() => {
      this.pollTimer = undefined;
      if (!this.disposed) {
        void this.pollOnce(false);
      }
    }, delayMs);
    timer.unref?.();
    this.pollTimer = timer;
  }

  private getActiveChatId(): string | undefined {
    try {
      const raw = this.options.getActiveChatId?.();
      const trimmed = typeof raw === 'string' ? raw.trim() : '';
      return trimmed || undefined;
    } catch {
      return undefined;
    }
  }

  private computeSignature(s: OrchestratorQueueStateView): string {
    const telemetrySig = s.telemetry
      ? {
          chatSessionId: s.telemetry.chatSessionId ?? null,
          sidebar: s.telemetry.sidebar,
          verifiedImplementations: s.telemetry.verifiedImplementations,
          holders: s.telemetry.activeBallHolders.map((h) => [h.spanId, h.workOrderId, h.actor, h.stage, h.attemptNo]),
          totals: s.telemetry.totals,
          governance: s.telemetry.governance ?? null,
          taskInteractions: s.telemetry.taskInteractions ?? null,
          integrationInteractions: s.telemetry.integrationInteractions ?? null,
          timeline: Array.isArray(s.telemetry.timelineEvents) && s.telemetry.timelineEvents.length > 0
            ? {
                count: s.telemetry.timelineEvents.length,
                lastId: s.telemetry.timelineEvents[s.telemetry.timelineEvents.length - 1]!.id,
                lastStatus: s.telemetry.timelineEvents[s.telemetry.timelineEvents.length - 1]!.status,
                lastTs: s.telemetry.timelineEvents[s.telemetry.timelineEvents.length - 1]!.timestamp,
              }
            : null,
          tasks: s.telemetry.taskSummaries.map((t) => [t.workOrderId, t.currentActor, t.currentStage, t.status, t.spanCount, t.totalTokens, t.costJpy]),
          procs: (s.telemetry.processSummaries ?? []).map((p) => [p.workOrderId, p.category, p.status, p.count, p.totalTokens, p.costJpy]),
          hourly: Array.isArray(s.telemetry.hourlyBuckets) && s.telemetry.hourlyBuckets.length > 0
            ? [s.telemetry.hourlyBuckets.length, s.telemetry.hourlyBuckets[s.telemetry.hourlyBuckets.length - 1]!.hourKey, s.telemetry.hourlyBuckets[s.telemetry.hourlyBuckets.length - 1]!.spans]
            : null,
          attachments: Array.isArray(s.telemetry.attachments)
            ? [s.telemetry.attachments.length, s.telemetry.attachments.reduce((acc, a) => acc + (a.sizeBytes || 0), 0)]
            : null,
          batches: (s.telemetry.batches ?? []).map((b) => [b.batchId, b.status, b.stagedSlugs.length, b.triageAttempts]),
          mermaid: s.telemetry.mermaid,
        }
      : null;
    return JSON.stringify({
      enabled: s.enabled,
      draining: s.draining,
      activeCounts: s.activeCounts,
      activeSessions: (s.activeSessions ?? []).map((as) => [as.id, as.itemId, as.slug ?? '', as.lane, as.status]),
      items: s.items,
      launchableItemIds: s.launchableItemIds,
      deferred: s.deferred,
      pendingHumanDecisions: (s.pendingHumanDecisions ?? []).map((h) => [h.id, h.workOrderId, h.reason, h.updatedAt]),
      telemetry: telemetrySig,
      lastError: s.lastError ?? null,
    });
  }

  private commitState(patch: Partial<OrchestratorQueueStateView>, forceTimestamp = false): void {
    if (this.disposed) return;
    const nextEnabled = patch.enabled !== undefined ? patch.enabled : this.safeIsEnabled();
    const nextDraining = patch.draining !== undefined ? patch.draining : this.draining;
    const nextTelemetry = 'telemetry' in patch ? patch.telemetry : this.state.telemetry;
    const nextActiveSessions = 'activeSessions' in patch ? patch.activeSessions : this.state.activeSessions;
    const nextPendingHreqs = 'pendingHumanDecisions' in patch ? patch.pendingHumanDecisions : this.state.pendingHumanDecisions;
    const candidate: OrchestratorQueueStateView = {
      enabled: nextEnabled,
      draining: nextDraining,
      updatedAt: this.state.updatedAt,
      activeCounts: patch.activeCounts ?? this.state.activeCounts,
      ...(nextActiveSessions !== undefined ? { activeSessions: nextActiveSessions } : {}),
      items: patch.items ?? this.state.items,
      launchableItemIds: patch.launchableItemIds ?? this.state.launchableItemIds,
      deferred: patch.deferred ?? this.state.deferred,
      ...(nextPendingHreqs !== undefined ? { pendingHumanDecisions: nextPendingHreqs } : {}),
      ...(nextTelemetry !== undefined ? { telemetry: nextTelemetry } : {}),
      ...(('lastError' in patch ? patch.lastError : this.state.lastError) !== undefined
        ? { lastError: 'lastError' in patch ? patch.lastError : this.state.lastError }
        : {}),
    };
    const nextSig = this.computeSignature(candidate);
    const shouldEmit = nextSig !== this.lastEmittedSig || (forceTimestamp && this.state.updatedAt === null);
    if (!shouldEmit) return;

    candidate.updatedAt = new Date().toISOString();
    this.state = candidate;
    this.lastEmittedSig = nextSig;
    const emitted = this.getState();
    try {
      this.options.onStateChange(emitted);
    } catch {
      /* isolate listener failures */
    }
  }

  private computeSnapshotStateKey(snapshot: Pick<OrchestratorSnapshotView, 'items' | 'plan'>): string {
    return JSON.stringify({
      items: (Array.isArray(snapshot.items) ? snapshot.items : []).map((i) => [i.id, i.stage, i.updatedAt ?? '']),
      launchable: (Array.isArray(snapshot.plan?.launchable) ? snapshot.plan!.launchable : []).map((l) => [l.itemId, l.lane]),
      deferred: (Array.isArray(snapshot.plan?.deferred) ? snapshot.plan!.deferred : []).map((d) => [d.slug, d.reason]),
    });
  }

  private deliveredMerges = new Set<string>();

  private applySnapshot(snapshot: OrchestratorSnapshotView): boolean {
    // A different drain process may have completed a merge, or the host restarted.
    const recent = snapshot.recentMerged ?? [];
    const promotions = snapshot.recentPromotions ?? [];
    const keys = [...recent.map(i => i.id), ...promotions.map(b => 'batch:' + b.batchId)];
    this.deliveredMerges = new Set(keys.filter(id => this.deliveredMerges.has(id)));
    for (const batch of promotions) {
      const itemId = 'batch:' + batch.batchId;
      if (!batch.chatSessionId || this.deliveredMerges.has(itemId)) continue;
      const summary = batch.slugs.length + ' tasks merged into the dedicated worktree (' + batch.head.slice(0, 8) + ').';
      this.emitItemNotification({
        itemId, slug: batch.batchId, sourceChatId: batch.chatSessionId, lane: 'merge',
        stage: 'MERGED', status: 'done', recovered: true, notificationBody: summary,
        markdown: '✅ ' + summary + '\n\n' + batch.slugs.map(s => '- `' + s + '`').join('\n') +
          '\n\nMerging into main is a separate step. Review the dedicated worktree diff.',
      });
    }
    for (const item of recent) {
      if (!item.sourceChatId || item.stage !== 'MERGED' || this.deliveredMerges.has(item.id)) continue;
      const notice = buildCompletedNotification('merge', item);
      if (notice) this.emitItemNotification({ ...notice, recovered: true });
    }
    const launchableCount = snapshot.plan?.launchable?.length ?? 0;
    const snapKey = this.computeSnapshotStateKey(snapshot);
    this.lastSnapshotStateKey = snapKey;

    if (!this.draining && this.circuitOpen) {
      if (launchableCount === 0 || (this.circuitOpenedSnapshotSig !== null && snapKey !== this.circuitOpenedSnapshotSig)) {
        this.circuitOpen = false;
        this.circuitOpenedSnapshotSig = null;
        this.consecutiveErrors = 0;
      }
    }

    if (!this.draining && !this.circuitOpen && this.consecutiveErrors > 0 && launchableCount === 0) {
      this.consecutiveErrors = 0;
    }
    this.publishSnapshot(snapshot, !this.draining && !this.circuitOpen && this.consecutiveErrors === 0);
    return keys.every(id => this.deliveredMerges.has(id));
  }

  private publishSnapshot(snapshot: OrchestratorSnapshotView, shouldClearError: boolean): void {
    const counts = snapshot.plan?.activeCounts ?? { design: 0, impl: 0, merge: 0 };
    const items = Array.isArray(snapshot.items) ? snapshot.items : [];
    const deferred = Array.isArray(snapshot.plan?.deferred) ? snapshot.plan.deferred : [];
    const launchableItemIds = Array.isArray(snapshot.plan?.launchable) ? snapshot.plan.launchable.map(d => d.itemId) : [];
    let telemetry: ExecutionTelemetryView | undefined;
    if (snapshot.telemetry && typeof snapshot.telemetry === 'object') {
      const mermaidSrc = typeof snapshot.telemetry.mermaid === 'string' ? snapshot.telemetry.mermaid : '';
      let mermaidSvg: string | undefined;
      if (mermaidSrc) {
        const rendered = renderMermaidSvg(mermaidSrc);
        if (rendered.ok) mermaidSvg = rendered.svg;
      }
      telemetry = {
        ...snapshot.telemetry,
        ...(mermaidSvg ? { mermaidSvg } : {}),
      };
    }

    this.commitState(
      {
        enabled: this.safeIsEnabled(),
        activeCounts: {
          design: counts.design ?? 0,
          impl: counts.impl ?? 0,
          ...(typeof counts.review === 'number' ? { review: counts.review } : {}),
          merge: counts.merge ?? 0,
        },
        activeSessions: Array.isArray(snapshot.activeSessions) ? snapshot.activeSessions : [],
        items,
        launchableItemIds,
        deferred,
        pendingHumanDecisions: Array.isArray(snapshot.pendingHumanDecisions) ? snapshot.pendingHumanDecisions.filter(r => !r.terminalTargetsOnly) : [],
        telemetry,
        ...(shouldClearError ? { lastError: undefined } : {}),
      },
      true,
    );
  }

  private async executeStatusPoll(viewOnly = false): Promise<OrchestratorSnapshotView | null> {
    while (this.polling && this.activePollPromise) await this.activePollPromise.catch(() => null);
    if (this.disposed) return null;
    if (this.viewVisible) this.updateViewWatcher();
    // A scheduled status read also covers changes still in the grouping window.
    clearTimeout(this.viewTimer);
    this.viewTimer = undefined;
    const revision = this.viewRevision;
    const repoRoot = this.options.getRepoRoot();
    if (!this.canRunCli(repoRoot)) {
      if (viewOnly) return null;
      const enabled = this.safeIsEnabled();
      if (enabled !== this.state.enabled || this.state.draining !== this.draining) {
        this.commitState({ enabled });
      }
      this.lastDbFingerprint = null;
      return null;
    }

    this.polling = true;
    const activeChatId = this.getActiveChatId();
    // A write while status is in flight may be newer than the returned snapshot.
    // Only the fingerprint from before a successful read can suppress the next poll.
    const fingerprint = !viewOnly && this.usesDbFingerprint ? this.readDbFingerprint(repoRoot) : null;
    const run = (async (): Promise<OrchestratorSnapshotView | null> => {
      try {
        const cliPath = this.getCliPath();
        const snapshot = await this.cliFn<OrchestratorSnapshotView>({
          repoRoot,
          command: {
            kind: 'status',
            includeTerminal: false,
            ...this.buildDispatchLimitFlags(),
            ...(activeChatId ? { chatId: activeChatId } : {}),
          },
          ...(cliPath ? { cliPath } : {}),
        });
        if (this.disposed || repoRoot !== this.options.getRepoRoot()) return null;
        if (viewOnly) {
          if (this.viewRevision === revision && this.getActiveChatId() === activeChatId) this.publishSnapshot(snapshot, false);
          return null;
        }
        if (this.getActiveChatId() !== activeChatId) {
          this.pendingNudge = true;
          return null;
        }
        // Chat file recovery does not change SQLite. Retry on the next
        // scheduled poll even when the database fingerprint is unchanged.
        this.lastDbFingerprint = this.applySnapshot(snapshot) ? fingerprint : null;
        return snapshot;
      } catch (err: unknown) {
        if (this.disposed || viewOnly || repoRoot !== this.options.getRepoRoot()) return null;
        this.lastDbFingerprint = null;
        if (this.getActiveChatId() !== activeChatId) {
          this.pendingNudge = true;
          return null;
        }
        this.commitState({
          enabled: this.safeIsEnabled(),
          lastError: formatErrorMessage(err),
        });
        return null;
      } finally {
        this.polling = false;
        this.activePollPromise = null;
        if (this.viewDirty) {
          this.viewDirty = false;
          this.invalidateView();
        }
        if (!viewOnly && !this.disposed) {
          if (this.getActiveChatId() === activeChatId) this.lastActiveChatId = activeChatId;
          else this.pendingNudge = true;
        }
      }
    })();

    this.activePollPromise = run;
    return run;
  }

  private async runDeadWorkerReconcile(repoRoot: string): Promise<boolean> {
    if (this.disposed || !this.canRunCli(repoRoot)) return false;
    try {
      const cliPath = this.getCliPath();
      const autoRetry = this.safeIsEnabled();
      const res = await this.cliFn<OrchestratorReconcileResultView>({
        repoRoot,
        command: {
          kind: 'reconcile',
          deadOnly: true,
          ...(autoRetry ? { autoRetry: true } : {}),
        },
        ...(cliPath ? { cliPath } : {}),
      });
      if (this.disposed) return false;
      const autoRetried = Array.isArray(res?.autoRetried) ? res.autoRetried : [];
      const autoRetriedIds = new Set(autoRetried.map((it) => it.id));
      const reconciled = Array.isArray(res?.reconciled) ? res.reconciled : [];
      const reconciledSpans = Array.isArray(res?.reconciledSpans) ? res.reconciledSpans : [];

      for (const item of autoRetried) {
        this.emitItemNotification({
          itemId: item.id,
          slug: item.slug,
          stage: item.stage,
          lane: item.stage === 'DESIGN_QUEUED' ? 'design' : item.stage === 'MERGE_QUEUED' ? 'merge' : 'impl',
          ...(item.sourceChatId !== undefined ? { sourceChatId: item.sourceChatId } : {}),
          status: 'done',
          markdown: `🔄 Interruption detected after a reload or similar event. Returned \`${item.slug}\` to the automatic resume queue.`,
          notificationBody: `Interruption detected. Returned ${item.slug} to the automatic resume queue.`,
        });
      }
      for (const entry of reconciled) {
        if (autoRetriedIds.has(entry.item.id)) continue;
        if (entry.item.stage === 'DISCARDED' || entry.item.stage === 'MERGED') {
          this.emitItemNotification({
            itemId: entry.item.id,
            cleanupSessionId: entry.session.id,
            slug: entry.item.slug,
            stage: entry.item.stage,
            lane: entry.session.lane,
            ...(entry.item.sourceChatId !== undefined ? { sourceChatId: entry.item.sourceChatId } : {}),
            status: 'done',
            markdown: `🧹 Canceled or completed task \`${entry.item.slug}\` had stale sessions and scope locks released automatically.`,
            notificationBody: `${entry.item.slug} had stale sessions and scope locks released automatically.`,
          });
          continue;
        }
        this.emitItemNotification(
          buildFailedNotification(
            entry.session.lane,
            entry.item,
            'Process interrupted. Automatic resume limit reached or automatic runs disabled.',
          ),
        );
      }
      return reconciled.length > 0 || reconciledSpans.length > 0 || autoRetried.length > 0;
    } catch {
      return false;
    }
  }

  private async pollOnce(force = false): Promise<void> {
    if (this.disposed) return;
    if (this.polling) {
      this.pendingNudge = true;
      return;
    }

    try {
      const repoRoot = this.options.getRepoRoot();
      if (this.reconcileOnStart && !this.hasRunStartupReconcile && this.canRunCli(repoRoot)) {
        this.hasRunStartupReconcile = true;
        this.lastDeadCheckAt = Date.now();
        await this.runDeadWorkerReconcile(repoRoot);
        if (this.disposed) return;
      }
      const currentChatId = this.getActiveChatId();
      const chatChanged = currentChatId !== this.lastActiveChatId;
      if (this.usesDbFingerprint && !force && !chatChanged && !this.draining && this.lastDbFingerprint !== null) {
        const currentFingerprint = this.readDbFingerprint(repoRoot);
        if (currentFingerprint === this.lastDbFingerprint) {
          const enabled = this.safeIsEnabled();
          if (enabled !== this.state.enabled || this.state.draining !== this.draining) {
            this.commitState({ enabled });
          }
          return;
        }
      }
      let snapshot = await this.executeStatusPoll();
      if (this.disposed) return;

      if (this.reconcileOnStart && !this.draining && snapshot && this.canRunCli(repoRoot)) {
        const counts = snapshot.plan?.activeCounts ?? { design: 0, impl: 0, merge: 0 };
        const activeTotal = (counts.design ?? 0) + (counts.impl ?? 0) + (counts.review ?? 0) + (counts.merge ?? 0);
        const holderCount = snapshot.telemetry?.activeBallHolders?.length ?? 0;
        if ((activeTotal > 0 || holderCount > 0) && Date.now() - this.lastDeadCheckAt >= DEAD_CHECK_THROTTLE_MS) {
          this.lastDeadCheckAt = Date.now();
          const healed = await this.runDeadWorkerReconcile(repoRoot);
          if (healed && !this.disposed) {
            snapshot = await this.executeStatusPoll();
            if (this.disposed) return;
          }
        }
      }

      const launchableCount = Array.isArray(snapshot?.plan?.launchable) ? snapshot.plan.launchable.length : 0;
      if (snapshot && !this.draining && launchableCount === 0) {
        this.emitEscalationAndDeadlockNotifications(snapshot);
      }
      if (launchableCount > 0 && this.safeIsEnabled() && !this.draining && !this.circuitOpen) {
        void this.drainLoop();
      }
    } finally {
      if (!this.disposed) {
        if (this.pendingNudge) {
          this.pendingNudge = false;
          void this.pollOnce(true);
        } else {
          this.scheduleNextPoll();
        }
      }
    }
  }

  private emitItemNotification(notification: OrchestratorItemNotification): void {
    if (this.disposed) return;
    try {
      this.options.onItemNotification(notification);
      if (notification.stage === 'MERGED' && notification.status === 'done' && !notification.cleanupSessionId) {
        this.deliveredMerges.add(notification.itemId);
      }
    } catch {
      /* isolate listener failures */
    }
  }

  private emitNotificationsFromResult(result: OrchestratorRunResultView): OrchestratorTriageOutcomeView[] {
    const completed = Array.isArray(result.completed) ? result.completed : [];
    const failed = Array.isArray(result.failed) ? result.failed : [];
    const triaged = Array.isArray(result.triaged) ? result.triaged : [];
    const snapshotItems = Array.isArray(result.snapshot?.items) ? result.snapshot.items : [];

    const latestItemById = new Map<string, OrchestratorItemView>();
    const latestItemBySlug = new Map<string, OrchestratorItemView>();
    for (const it of snapshotItems) {
      latestItemById.set(it.id, it);
      latestItemBySlug.set(it.slug, it);
    }

    const completedSlugs = new Set<string>();
    const completedItemBySlug = new Map<string, OrchestratorItemView>();
    for (const entry of completed) {
      completedSlugs.add(entry.item.slug);
      completedItemBySlug.set(entry.item.slug, entry.item);
    }

    const failedItemBySlug = new Map<string, OrchestratorItemView>();
    for (const entry of failed) {
      failedItemBySlug.set(entry.item.slug, entry.item);
    }

    const stateItemBySlug = new Map<string, OrchestratorItemView>();
    for (const it of this.state.items) {
      stateItemBySlug.set(it.slug, it);
    }

    const resolvedTier2Slugs = new Set<string>();
    for (const t of triaged) {
      if (this.disposed) return [];
      if (t.status !== 'resolved_tier2') continue;
      resolvedTier2Slugs.add(t.workOrderId);
      const dedupeKey = `${t.workOrderId}:${t.triggerId || ''}:${t.attempt}`;
      if (this.notifiedTriageResolvedKeys.has(dedupeKey)) continue;
      this.notifiedTriageResolvedKeys.add(dedupeKey);
      const item =
        latestItemBySlug.get(t.workOrderId)
        ?? completedItemBySlug.get(t.workOrderId)
        ?? failedItemBySlug.get(t.workOrderId)
        ?? stateItemBySlug.get(t.workOrderId);
      this.emitItemNotification(buildAutoTriageResolvedNotification(t, item));
    }

    for (const entry of completed) {
      if (this.disposed) return [];
      const notification = buildCompletedNotification(entry.lane, entry.item);
      if (notification) {
        this.notifiedItemStageKeys.add(itemStageNotificationKey(entry.item));
        this.emitItemNotification(notification);
      }
    }

    for (const entry of failed) {
      if (this.disposed) return [];
      const latest = latestItemById.get(entry.item.id) ?? latestItemBySlug.get(entry.item.slug);
      const effectiveStage = latest?.stage ?? entry.item.stage;
      if (effectiveStage !== 'BLOCKED' && effectiveStage !== 'VERIFY_FAILED') continue;
      if (!latest && (resolvedTier2Slugs.has(entry.item.slug) || completedSlugs.has(entry.item.slug))) continue;
      const targetItem = latest ?? entry.item;
      this.notifiedItemStageKeys.add(itemStageNotificationKey(targetItem));
      this.emitItemNotification(buildFailedNotification(entry.lane, targetItem, entry.error));
    }

    return triaged.filter((t) => t.status === 'escalated_human');
  }

  private emitEscalationAndDeadlockNotifications(
    snapshot: OrchestratorSnapshotView,
    fallbackEscalations?: readonly OrchestratorTriageOutcomeView[],
  ): void {
    if (this.disposed) return;
    const items = Array.isArray(snapshot.items) ? snapshot.items : [];
    const itemBySlug = new Map<string, OrchestratorItemView>();
    const itemById = new Map<string, OrchestratorItemView>();
    for (const it of items) {
      itemBySlug.set(it.slug, it);
      itemById.set(it.id, it);
    }

    const pendingHreqs = Array.isArray(snapshot.pendingHumanDecisions) ? snapshot.pendingHumanDecisions : [];
    const coveredSlugs = new Set<string>();
    for (const req of pendingHreqs) {
      if (this.disposed) return;
      coveredSlugs.add(req.workOrderId);
      for (const woId of req.affectedWorkOrders) coveredSlugs.add(woId);
      if (req.terminalTargetsOnly) continue;
      const dedupeKey = `${req.id}:${req.occurrenceCount ?? 1}`;
      if (this.notifiedHumanDecisionIds.has(dedupeKey)) continue;
      this.notifiedHumanDecisionIds.add(dedupeKey);
      for (const s of [req.workOrderId, ...req.affectedWorkOrders]) {
        const it = itemBySlug.get(s);
        if (it) this.notifiedItemStageKeys.add(itemStageNotificationKey(it));
      }
      const sourceChatId = req.sourceChatId ?? itemBySlug.get(req.workOrderId)?.sourceChatId ?? null;
      // Chat-backed notices are deduplicated against saved messages.
      const store = !sourceChatId && this.options.decisionState;
      if (store) {
        const key = 'crucible.decisionNotices.' + this.options.getRepoRoot();
        const recent = store.get<string[]>(key) ?? [];
        if (recent.includes(dedupeKey)) continue;
        void Promise.resolve(store.update(key, [...recent.slice(-511), dedupeKey])).catch(() => {});
      }
      this.emitItemNotification(buildHumanDecisionNotification(req, sourceChatId));
    }

    for (const t of fallbackEscalations ?? []) {
      if (this.disposed) return;
      if (coveredSlugs.has(t.workOrderId)) continue;
      const fallbackKey = `triage:${t.workOrderId}:${t.triggerId || ''}:${t.attempt}:${t.summary.slice(0, 80)}`;
      if (this.notifiedHumanDecisionIds.has(fallbackKey)) continue;
      this.notifiedHumanDecisionIds.add(fallbackKey);
      coveredSlugs.add(t.workOrderId);
      const it = itemBySlug.get(t.workOrderId);
      if (it) this.notifiedItemStageKeys.add(itemStageNotificationKey(it));
      const inferredReason = /death[- ]spiral/i.test(t.summary)
        ? 'death_spiral_detected'
        : /integration batch/i.test(t.summary)
          ? 'batch_integration_non_convergence'
          : 'orchestrator_non_convergence';
      this.emitItemNotification(
        buildHumanDecisionNotification(
          {
            id: t.triggerId || fallbackKey,
            workOrderId: t.workOrderId,
            affectedWorkOrders: [t.workOrderId],
            reason: inferredReason,
            summary: t.summary,
            options: [],
            createdAt: '',
            updatedAt: '',
          },
          it?.sourceChatId ?? null,
        ),
      );
    }

    for (const key of [...this.notifiedItemStageKeys]) {
      const sep = key.indexOf(':');
      if (sep <= 0) continue;
      const id = key.slice(0, sep);
      const current = itemById.get(id);
      if (!current || itemStageNotificationKey(current) !== key) {
        this.notifiedItemStageKeys.delete(key);
      }
    }

    const counts = snapshot.plan?.activeCounts ?? { design: 0, impl: 0, merge: 0 };
    const activeTotal = (counts.design ?? 0) + (counts.impl ?? 0) + (counts.review ?? 0) + (counts.merge ?? 0) + (Array.isArray(snapshot.activeSessions) ? snapshot.activeSessions.length : 0);
    const launchableCount = Array.isArray(snapshot.plan?.launchable) ? snapshot.plan.launchable.length : 0;
    if (activeTotal > 0 || launchableCount > 0) {
      this.lastDeadlockSigByChat.clear();
      return;
    }

    const deferred = classifyDeferred(snapshot.plan?.deferred ?? [])
      // A blocked parent already has its own notification. Keep missing,
      // discarded and cross-chat dependencies visible to the waiting chat.
      .filter(d => !(d.reason === 'dependency_blocked' && d.details?.length && d.details.every(detail => {
        const [slug, stage] = detail.split(':');
        const parent = itemBySlug.get(slug ?? '');
        const child = itemById.get(d.itemId) ?? itemBySlug.get(d.slug);
        return stage === 'BLOCKED' && parent?.stage === 'BLOCKED' && child && child.sourceChatId === parent.sourceChatId;
      })))
      .filter(d => d.reason !== 'dependency_unmet' && d.reason !== 'triage_in_progress' && !coveredSlugs.has(d.slug));
    const staged = items.filter((i) => i.stage === 'STAGED');
    const unnotifiedBlocked = items.filter(
      (i) => (i.stage === 'BLOCKED' || i.stage === 'VERIFY_FAILED') &&
        !this.notifiedItemStageKeys.has(itemStageNotificationKey(i)) &&
        !coveredSlugs.has(i.slug),
    );
    if (deferred.length === 0 && staged.length === 0 && unnotifiedBlocked.length === 0) {
      this.lastDeadlockSigByChat.clear();
      return;
    }

    const groups = new Map<string, { blocked: OrchestratorItemView[]; deferred: OrchestratorDeferredView[]; staged: OrchestratorItemView[] }>();
    const ensureGroup = (chatKey: string) => {
      let g = groups.get(chatKey);
      if (!g) {
        g = { blocked: [], deferred: [], staged: [] };
        groups.set(chatKey, g);
      }
      return g;
    };
    for (const it of unnotifiedBlocked) {
      ensureGroup((it.sourceChatId ?? '').trim()).blocked.push(it);
    }
    for (const d of deferred) {
      const it = itemById.get(d.itemId) ?? itemBySlug.get(d.slug);
      ensureGroup((it?.sourceChatId ?? '').trim()).deferred.push(d);
    }
    for (const it of staged) {
      ensureGroup((it.sourceChatId ?? '').trim()).staged.push(it);
    }

    for (const [chatKey, group] of groups.entries()) {
      const sig = JSON.stringify({
        b: group.blocked.map((i) => [i.id, i.stage, i.blockedReason ?? '']).sort(),
        d: group.deferred.map((d) => [d.itemId, d.reason]).sort(),
        s: group.staged.map((i) => i.id).sort(),
      });
      if (this.lastDeadlockSigByChat.get(chatKey) === sig) continue;
      this.lastDeadlockSigByChat.set(chatKey, sig);
      this.emitItemNotification(buildDeadlockWatchdogNotification(chatKey || null, group));
    }
  }

  private async drainLoop(): Promise<void> {
    if (this.disposed || this.draining) return;
    this.draining = true;
    this.commitState({ enabled: this.safeIsEnabled(), draining: true });
    this.scheduleNextPoll();

    let lastRefreshed: OrchestratorSnapshotView | null = null;
    const pendingFallbackEscalations: OrchestratorTriageOutcomeView[] = [];

    try {
      while (!this.disposed && this.safeIsEnabled()) {
        const repoRoot = this.options.getRepoRoot();
        if (!this.canRunCli(repoRoot)) break;

        let result: OrchestratorRunResultView;
        try {
          const cliPath = this.getCliPath();
          result = await this.cliFn<OrchestratorRunResultView>({
            repoRoot,
            command: { kind: 'run', mode: this.runMode, skipMerge: false, ...this.buildDispatchLimitFlags() },
            ...(cliPath ? { cliPath } : {}),
          });
        } catch (err: unknown) {
          if (this.disposed) return;
          this.consecutiveErrors += 1;
          const errMsg = formatErrorMessage(err);
          if (this.consecutiveErrors >= this.maxConsecutiveErrors) {
            this.circuitOpen = true;
            this.circuitOpenedSnapshotSig = this.lastSnapshotStateKey;
            this.commitState({ enabled: this.safeIsEnabled(), lastError: errMsg });
            this.emitItemNotification({
              itemId: `auto-drain-circuit:${this.consecutiveErrors}`,
              slug: 'auto-drain',
              stage: 'BLOCKED',
              lane: 'impl',
              sourceChatId: this.lastActiveChatId ?? null,
              status: 'error',
              markdown: `⚠️ Automatic runs paused after ${this.consecutiveErrors} consecutive errors: ${errMsg}\n\nFix the cause, then run \`/queue run\` or submit a new task to resume automatically.`,
              notificationBody: `Automatic runs paused after ${this.consecutiveErrors} consecutive errors: ${errMsg}`,
            });
            break;
          }
          this.commitState({ enabled: this.safeIsEnabled(), lastError: errMsg });
          if (this.errorRetryDelayMs > 0) {
            const delayMs = Math.min(2_000, this.errorRetryDelayMs * 2 ** (this.consecutiveErrors - 1));
            await new Promise<void>((resolve) => {
              const t = setTimeout(resolve, delayMs);
              if (typeof t.unref === 'function') t.unref();
            });
            if (this.disposed) return;
          }
          continue;
        }

        if (this.disposed) return;
        this.consecutiveErrors = 0;
        this.circuitOpen = false;
        this.circuitOpenedSnapshotSig = null;
        this.commitState({ enabled: this.safeIsEnabled(), lastError: undefined });

        const escalated = this.emitNotificationsFromResult(result);
        if (escalated.length > 0) pendingFallbackEscalations.push(...escalated);
        if (this.disposed) return;

        const refreshed = await this.executeStatusPoll();
        if (this.disposed) return;
        lastRefreshed = refreshed;
        const launchableCount = Array.isArray(refreshed?.plan?.launchable) ? refreshed.plan.launchable.length : 0;
        const claimedCount = typeof result.claimedCount === 'number'
          ? result.claimedCount
          : (result.completed.length + result.failed.length);
        const hadTriageProgress = Array.isArray(result.triaged)
          && result.triaged.some((t) => t.status === 'resolved_tier2');
        if (!refreshed || result.ticksExecuted === 0 || (claimedCount === 0 && !hadTriageProgress) || launchableCount === 0) {
          break;
        }
      }
      if (!this.disposed && lastRefreshed) {
        this.emitEscalationAndDeadlockNotifications(lastRefreshed, pendingFallbackEscalations);
      }
    } finally {
      this.draining = false;
      if (!this.disposed) {
        this.commitState({ enabled: this.safeIsEnabled(), draining: false });
        this.scheduleNextPoll();
        if (this.pendingNudge && !this.polling) {
          this.pendingNudge = false;
          void this.pollOnce(true);
        }
      }
    }
  }
}
