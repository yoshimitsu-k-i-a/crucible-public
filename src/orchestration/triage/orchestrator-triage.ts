import { hasPdmReceipt } from '../../governance/protocol/pdm-relay.js';
import { consultProductManager, type PmAdvisor, type PmDecision } from './product-ledger.js';
import { productAdvisor } from './product-advisor.js';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_CONFIG, loadConfig, normalizeWinPath } from '../../config.js';
import { computeSpanUsage, finishExecutionSpanSafe, startExecutionSpanSafe } from '../../observability/telemetry/execution-telemetry.js';
import { isChatScopedSessionId } from '../integration/integration-batch.js';
import { checkPidWorkerAlive } from '../queue/orchestrator.js';
import { ensureOrchestratorIsolationEnv } from '../dispatch/orchestrator-isolation.js';
import {
  getOrchestratorLogicalView,
  requestHumanDecision,
  sanitizeTextForOrchestrator,
  type OrchestratorLogicalView,
} from '../../governance/protocol/protocol-ledger.js';
import { parseAgyStreamJson, resolveAgyModelInvocation } from '../../execution/runners/agy-runner.js';
import { requireProviderBinary, runChildProcess, withTempDir } from '../../execution/runners/process-runner.js';
import { withStateDb, type ProtocolMessageRecord } from '../../infrastructure/database/state-db.js';
import type { CrucibleConfig, TokenUsage } from '../../types.js';

export const DEFAULT_MAX_AUTO_TRIAGE_PER_REVISION = 2;
export const DEFAULT_AUTO_TRIAGE_TIMEOUT_MS = 180_000;

export interface PendingTriageTrigger {
  kind: 'product_quality_alert' | 'scope_escalation';
  id: string;
  workOrderId: string;
  revision: number;
  payload: Record<string, unknown>;
  createdAt: string;
}

export interface AutonomousTriageInvocation {
  repoRoot: string;
  isolationDir: string;
  model: string;
  effort: string;
  prompt: string;
  permissionAllowRules: readonly string[];
  timeoutMs: number;
  env: NodeJS.ProcessEnv;
}

export type AutonomousTriageInvokeFn = (
  req: AutonomousTriageInvocation,
) => Promise<{ text: string; observedModel?: string; usage?: TokenUsage }>;

export interface AutonomousTriageOutcome {
  workOrderId: string;
  triggerId: string;
  triggerKind: 'product_quality_alert' | 'scope_escalation';
  status: 'resolved_tier2' | 'escalated_human' | 'unresolved' | 'skipped_no_trigger';
  attempt: number;
  summary: string;
}

function parseJsonObject(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function resolveDefaultCliPath(): string {
  const selfDir = path.dirname(fileURLToPath(import.meta.url));
  return normalizeWinPath(path.join(selfDir, '../../cli.js'));
}

/** Lists OPEN product_quality_alert and scope_escalation messages awaiting Coordinator triage. */
export function listPendingTriageTriggers(
  repoRoot: string,
  opts?: { workOrderId?: string },
): PendingTriageTrigger[] {
  const root = normalizeWinPath(repoRoot);
  return withStateDb(root, (db) => {
    const alerts = db.listProtocolMessages({
      kind: 'product_quality_alert',
      status: 'OPEN',
      ...(opts?.workOrderId ? { workOrderId: opts.workOrderId } : {}),
    });
    const escalations = db.listProtocolMessages({
      kind: 'scope_escalation',
      status: 'OPEN',
      ...(opts?.workOrderId ? { workOrderId: opts.workOrderId } : {}),
    });
    const toTrigger = (m: ProtocolMessageRecord): PendingTriageTrigger => ({
      kind: m.kind === 'scope_escalation' ? 'scope_escalation' : 'product_quality_alert',
      id: m.id,
      workOrderId: m.workOrderId,
      revision: m.revision,
      payload: parseJsonObject(m.payloadJson),
      createdAt: m.createdAt,
    });
    return [...alerts.map(toTrigger), ...escalations.map(toTrigger)]
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  });
}

function sanitizePayloadValueForO(value: unknown): unknown {
  if (typeof value === 'string') return sanitizeTextForOrchestrator(value);
  if (Array.isArray(value)) return value.map(sanitizePayloadValueForO);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (k === 'physicalScopeGlobs' || k === 'filePath' || k === 'rawBlockedPaths') continue;
      out[k] = sanitizePayloadValueForO(v);
    }
    return out;
  }
  return value;
}

export interface FailedBatchTriageContext {
  batchId: string;
  status: string;
  failureReason: string | null;
  stagedSlugs: string[];
  orphanedStagedSlugs?: string[];
  triageAttempts: number;
}

/** Builds a strictly implementation-blind autonomous triage prompt for Coordinator (O). */
export function buildAutonomousTriagePrompt(params: {
  trigger: PendingTriageTrigger;
  logicalView: OrchestratorLogicalView;
  pm?: PmDecision | null;
  failedBatch?: FailedBatchTriageContext | null;
}): string {
  const wo = params.logicalView.workOrders.find((w) => w.id === params.trigger.workOrderId);
  const safePayload = sanitizePayloadValueForO(params.trigger.payload);
  const relevantRulings = params.logicalView.activeRulings
    .filter((r) => r.affectedWorkOrders.includes(params.trigger.workOrderId))
    .slice(0, 5)
    .map((r) => `- ${r.id} (${r.authorityTier}): ${sanitizeTextForOrchestrator(r.decisionSummary)}`);

  const lines: string[] = [
    'You are the code-isolated Crucible Coordinator (O) invoked autonomously to triage an open review/scope trigger.',
    'Do NOT request or emit file paths, globs, code snippets, or internal symbols.',
    'Use ONLY `crucible-coord` MCP tools (`coord_get_state`, `coord_inspect`, `coord_record_decision`, `coord_retry_batch`, `coord_issue_task`, `coord_request_human_decision`).',
    '- PdM is the sole human contact. Submit questions through coord_request_human_decision for PdM delivery. Never infer consent or record human approval.',
    '- When root cause is unclear from the alert payload alone, call `coord_inspect({ question })` (Inspector R) first to investigate logs, failing tests, or worktree diff behavior before deciding.',
    '- Prefer revising the existing active/failed WorkOrder (`coord_record_decision` with `workOrderRevisions`) over issuing a new separate task (`coord_issue_task`) when fixing changes already in progress or unpromoted in a staging/worker worktree; only issue a new task when the fix is genuinely independent and scoped to the same session.',
    '',
    `## Trigger (${params.trigger.kind})`,
    `- **triggerId:** \`${params.trigger.id}\``,
    `- **workOrderId:** \`${params.trigger.workOrderId}\` (v${params.trigger.revision})`,
    `- **payload:** ${JSON.stringify(safePayload)}`,
  ];

  if (params.pm) {
    const { action, purpose, reason, instruction, correction, hypothesis, expected } = params.pm;
    lines.push('## Product Manager direction',
      'Use as guidance within Tier 2. Human corrections take precedence within existing policy.',
      'Never treat this as approval or authorization to loosen acceptance, waive a gate or change scope.',
      JSON.stringify({ action, purpose, reason, instruction, correction, hypothesis, expected }));
  }

  const payloadBatchId = typeof params.trigger.payload['integrationBatchId'] === 'string'
    ? params.trigger.payload['integrationBatchId'].trim()
    : '';
  const viewBatch = (params.logicalView.integrationBatches ?? []).find((b) =>
    b.status === 'FAILED' && (
      (payloadBatchId && b.batchId === payloadBatchId) ||
      Boolean(b.nonStagedMembers?.some((m) => m.workOrderId === params.trigger.workOrderId)) ||
      Boolean(b.orphanedStagedSlugs?.includes(params.trigger.workOrderId))
    ),
  );
  const failedBatch: FailedBatchTriageContext | null = params.failedBatch ?? (viewBatch
    ? {
        batchId: viewBatch.batchId,
        status: viewBatch.status,
        failureReason: viewBatch.failureSummary,
        stagedSlugs: [],
        ...(viewBatch.orphanedStagedSlugs?.length ? { orphanedStagedSlugs: viewBatch.orphanedStagedSlugs } : {}),
        triageAttempts: viewBatch.triageAttempts,
      }
    : null);
  if (failedBatch) {
    lines.push(
      '',
      '## Failed Integration Batch',
      `- **batchId:** \`${failedBatch.batchId}\``,
      `- **status:** \`${failedBatch.status}\``,
      `- **failureReason:** ${sanitizeTextForOrchestrator(failedBatch.failureReason ?? 'unknown')}`,
      ...(failedBatch.stagedSlugs.length > 0
        ? [`- **stagedSlugs:** ${failedBatch.stagedSlugs.join(', ')}`]
        : []),
      ...(failedBatch.orphanedStagedSlugs && failedBatch.orphanedStagedSlugs.length > 0
        ? [`- **orphanedStagedSlugs:** ${failedBatch.orphanedStagedSlugs.join(', ')}`]
        : []),
      `- **triageAttempts:** ${failedBatch.triageAttempts}`,
    );
  }

  if (wo) {
    lines.push(
      '',
      '## Target WorkOrder (Logical View)',
      `- **title:** ${wo.title}`,
      `- **purpose:** ${wo.purpose}`,
      `- **domains:** ${wo.domainIds.join(', ')}`,
      `- **complexity:** ${wo.complexity}`,
      `- **acceptanceCriteria:**`,
      ...wo.acceptanceCriteria.map((ac) => `  - ${ac}`),
      ...(wo.nonGoals.length > 0 ? ['- **nonGoals:**', ...wo.nonGoals.map((ng) => `  - ${ng}`)] : []),
    );
  }
  if (relevantRulings.length > 0) {
    lines.push('', '## Prior Rulings', ...relevantRulings);
  }

  if (/Domain worker: (?:packet too large|no suitable files selected)/i.test(JSON.stringify(safePayload))) {
    lines.push('', '## Domain worker input',
      'Domain workers can read indexed pages and stage line edits for large files. Per-call ceilings: Antigravity 190000 UTF-8 bytes, Claude 180000, Codex 1 MiB. Keep necessary large files in scope. Do not split source files to satisfy a transport limit. The audit budget applies only to review.',
      'Ask Inspector R whether all required resources are covered by the current grants. A user file list can only narrow those grants. Never ask for one.',
      'Prefer a revision using existing logical subscopes that cover the task. Avoid unchanged retries and review budget changes.',
      'If a boundary change is necessary, ask only for that decision in the language of the WorkOrder. State the missing resource, recommended change and effect of approval briefly.');
  }

  if (params.pm?.action === 'investigate') {
    lines.push('', '## Required investigation',
      'First call coord_inspect({ question }) to ask R for the smallest discriminating evidence. Poll a running inspection until complete.',
      'Compare the last two finding texts, resolved checks and remaining gaps. A FIX label alone cannot identify a defect.',
      'For missing edits inspect scope, write guards and environment before changing the plan.',
      'Record what changed and what remains unknown. Preserve the current approach if progress is supported.',
      'Only after inspection, use coord_record_decision within Tier 2 for a bounded next check or a justified revision.',
      'Keep the hold if evidence is still missing. Do not waive findings, approve or blindly retry. Use coord_request_human_decision for Tier 3.');
    return lines.join('\n');
  }

  lines.push(
    '',
    '## Required Action',
    'Resolve this trigger cleanly using exactly ONE of these paths:',
    ...(params.pm && params.pm.action !== 'continue'
      ? [
          '1. Revise via coord_record_decision with workOrderRevisions and an observable exit check. No waiver or unchanged retry.',
          '2. Escalate via coord_request_human_decision for any Tier 3 issue or if the plan cannot be revised safely.',
        ]
      : failedBatch
      ? [
          `1. **Tier 2 — Batch retry after ruling:** Call \`coord_record_decision\` with \`triggerKind: "${params.trigger.kind}"\`, \`triggerId: "${params.trigger.id}"\`, \`affectedWorkOrders\`, \`retryBatchOnly: true\` (and \`waivedFindings\` if waiving excessive findings), then call \`coord_retry_batch({ batchId: "${failedBatch.batchId}" })\`.`,
          '2. **Tier 2 — Targeted fix / revision:** Call `coord_record_decision` with `workOrderRevisions` (or `coord_issue_task` for a minimal targeted fix).',
          '3. **Tier 3 — Escalate to Human:** If blocked by payload/infrastructure limits, orphaned cancelled commits requiring batch discard, product purpose/boundary trade-offs, or non-convergence, call `coord_request_human_decision` with a clear structured summary stating (a) root cause, (b) completed vs blocked tasks, and (c) concrete recommended options.',
        ]
      : [
          `1. **Tier 2 — Waive excessive/out-of-ontology findings:** Call \`coord_record_decision\` with \`triggerKind: "${params.trigger.kind}"\`, \`triggerId: "${params.trigger.id}"\`, \`affectedWorkOrders: ["${params.trigger.workOrderId}"]\`, \`waivedFindings: [{ findingId, reason }]\`, and \`approveWaivedCandidate: true\` if the findings are outside the WorkOrder acceptance criteria and domain invariants.`,
          '2. **Tier 2 — Revise / spawn alternative worker / request zero-context review:** Call `coord_record_decision` with `workOrderRevisions` (or `requestZeroContextReview: true`, or `cancelWorkOrderIds` + `coord_issue_task` alternatives) to re-run cleanly.',
          '3. **Tier 3 — Escalate to Human:** Call `coord_request_human_decision` if resolving requires changing product purpose, domain/governance boundaries, breaking external contracts, or human preference judgment.',
        ]),
  );
  return lines.join('\n');
}

export interface CoordinatorAgyInvocationSpec {
  args: string[];
  settingsObj: Record<string, unknown>;
}

/** Resolves CLI flags and settings.json payload for Coordinator (O) `agy` invocations. */
export function buildCoordinatorAgyInvocationSpec(params: {
  model: string;
  effort: string;
  permissionAllowRules: readonly string[];
  settingsPath: string;
}): CoordinatorAgyInvocationSpec {
  const inv = resolveAgyModelInvocation(params.model, params.effort);
  const settingsObj: Record<string, unknown> = {
    permissions: {
      allow: Array.from(new Set(params.permissionAllowRules.map((r) => r.trim()).filter(Boolean))),
    },
    ...(inv.orchestratorPlanner ? { orchestrator: { planner: inv.orchestratorPlanner } } : {}),
  };
  const args = [
    '--disable-slash-commands',
    '--settings',
    params.settingsPath,
    '--model',
    inv.cliModel,
    ...(inv.omitEffort ? [] : ['--effort', params.effort]),
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--print=',
  ];
  return { args, settingsObj };
}

async function defaultInvokeCoordinatorAgy(req: AutonomousTriageInvocation): Promise<{ text: string; observedModel?: string; usage?: TokenUsage }> {
  const exe = requireProviderBinary('agy', undefined, req.env);
  return withTempDir('crucible-o-triage-', async (tmpDir) => {
    const settingsPath = path.join(tmpDir, 'settings.json');
    const { args, settingsObj } = buildCoordinatorAgyInvocationSpec({
      model: req.model,
      effort: req.effort,
      permissionAllowRules: req.permissionAllowRules,
      settingsPath,
    });
    fs.writeFileSync(settingsPath, `${JSON.stringify(settingsObj, null, 2)}\n`, 'utf8');
    const stdinText = `${JSON.stringify({ event: 'user', message: { role: 'user', content: req.prompt } })}\n`;
    const res = await runChildProcess({
      command: exe,
      args,
      cwd: req.isolationDir,
      env: req.env,
      timeoutMs: req.timeoutMs,
      stdinText,
    });
    const parsed = parseAgyStreamJson(res.stdout);
    const extracted = parsed.extractedText.trim() || res.stdout.trim();
    if (res.exitCode !== null && res.exitCode !== 0) {
      const detail = res.stderr.trim() || extracted || `exitCode=${res.exitCode}`;
      throw new Error(`Coordinator triage agy failed (exitCode=${res.exitCode}): ${detail.slice(0, 240)}`);
    }
    const observedModel = parsed.observedModel ?? undefined;
    return {
      text: extracted,
      ...(observedModel ? { observedModel } : {}),
      ...(parsed.usage ? { usage: parsed.usage } : {}),
    };
  });
}

function resolveOriginatingChatSessionId(
  repoRoot: string,
  workOrderId: string,
  failedBatch: FailedBatchTriageContext | null,
): string | undefined {
  return withStateDb(repoRoot, (db) => {
    const item = db.getOrchestratorItemBySlug(workOrderId);
    const wo = db.getWorkOrder(workOrderId);
    const batch = failedBatch ? db.getIntegrationBatch(failedBatch.batchId) : null;
    for (const candidate of [item?.sourceChatId, wo?.sessionId, batch?.chatSessionId]) {
      const trimmed = candidate?.trim();
      if (trimmed && isChatScopedSessionId(trimmed)) return trimmed;
    }
    return undefined;
  });
}

function reserveTriageAttempt(root: string, trigger: PendingTriageTrigger, maxAttempts: number, now: string) {
  const actionKind = 'orchestrator-auto-triage';
  const targetRef = `${trigger.workOrderId}:v${trigger.revision}`;
  // Checking ownership, charging the attempt and claiming its key must share
  // one write transaction. The previous owner may have just revised the WO.
  return withStateDb(root, (db) => db.runInTransaction(() => {
    if (db.getProtocolMessage(trigger.id)?.status !== 'OPEN') return { kind: 'closed' } as const;
    for (const claim of db.listLifecycleActionClaims({ actionKind, status: 'CLAIMED' })) {
      if (!claim.targetRef.startsWith(`${trigger.workOrderId}:v`)) continue;
      const worker = parseJsonObject(claim.evidenceJson)['workerRef'];
      if (typeof worker === 'string' && checkPidWorkerAlive(worker)) return { kind: 'busy' } as const;
    }
    const priorCount = db.listLifecycleActionClaims({ actionKind, targetRef }).filter((c) => {
      if (c.status === 'COMPLETED') return false;
      const id = parseJsonObject(c.evidenceJson)['triggerId'];
      return typeof id !== 'string' || !id.trim() || id.trim() === trigger.id;
    }).length;
    if (priorCount >= maxAttempts) return { kind: 'exhausted', priorCount } as const;
    const attempt = priorCount + 1;
    const reserved = db.claimLifecycleAction({
      actionKey: `orch-triage:${targetRef}:${attempt}:${trigger.id}`,
      actionKind, targetRef, triggerSource: 'orchestrate', initialStatus: 'CLAIMED',
      evidenceJson: JSON.stringify({ triggerId: trigger.id, triggerKind: trigger.kind, attempt, workerRef: `pid:${process.pid}` }),
      detail: `attempt ${attempt}/${maxAttempts} for ${trigger.id}`,
      now,
    });
    if (!reserved.claimed) return { kind: 'busy' } as const;
    return { kind: 'owned', claimId: reserved.claim.claimId, attempt } as const;
  }));
}

function extractTriageRootCause(
  trigger: PendingTriageTrigger,
  failedBatch: FailedBatchTriageContext | null,
): string {
  const parts: string[] = [];
  if (failedBatch?.failureReason?.trim()) {
    parts.push(sanitizeTextForOrchestrator(failedBatch.failureReason).slice(0, 260));
  }
  const p = trigger.payload;
  for (const key of ['productImpactSummary', 'contractGap', 'summary', 'blockerKind', 'reason'] as const) {
    const val = p[key];
    if (typeof val === 'string' && val.trim()) {
      const cleaned = sanitizeTextForOrchestrator(val).slice(0, 240);
      if (!parts.some((existing) => existing.includes(cleaned) || cleaned.includes(existing))) {
        parts.push(cleaned);
      }
    }
  }
  const findings = Array.isArray(p['findingsSummary']) ? p['findingsSummary'] : [];
  for (const rawF of findings.slice(0, 2)) {
    if (!rawF || typeof rawF !== 'object') continue;
    const f = rawF as Record<string, unknown>;
    const fSummary = typeof f['summary'] === 'string' ? sanitizeTextForOrchestrator(f['summary']).slice(0, 140) : '';
    const fId = typeof f['id'] === 'string' ? sanitizeTextForOrchestrator(f['id']) : '';
    if (fSummary) parts.push(`${fId ? `${fId}: ` : ''}${fSummary}`);
  }
  return (parts.join(' | ') || `${trigger.kind} "${trigger.id}" remained unresolved`).slice(0, 480);
}

function buildTriageEscalationOptions(trigger: PendingTriageTrigger): string[] {
  const rawOpts = trigger.payload['options'];
  if (Array.isArray(rawOpts)) {
    const valid = rawOpts
      .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
      .map((item) => sanitizeTextForOrchestrator(item).slice(0, 160));
    if (valid.length > 0) return valid;
  }
  return trigger.kind === 'scope_escalation'
    ? [
        'Approve expanded scope / governance exception',
        'Revise WorkOrder requirements or scope',
        'Cancel task',
      ]
    : [
        'Inspect findings and record Tier 2 ruling or retry',
        'Provide revised direction',
        'Cancel task',
      ];
}

function findOpenNonConvergenceRequest(
  repoRoot: string,
  workOrderId: string,
): ProtocolMessageRecord | null {
  return withStateDb(repoRoot, (db) =>
    db.listProtocolMessages({ kind: 'human_decision_request', status: 'OPEN' }).find((m) => {
      const p = parseJsonObject(m.payloadJson);
      if (p['reason'] !== 'orchestrator_non_convergence') return false;
      if (m.workOrderId === workOrderId) return true;
      return Array.isArray(p['affectedWorkOrders']) && p['affectedWorkOrders'].includes(workOrderId);
    }) ?? null,
  );
}

function escalateTriageToHuman(params: {
  repoRoot: string;
  trigger: PendingTriageTrigger;
  failedBatch: FailedBatchTriageContext | null;
  attempts: number;
  maxAttempts: number;
  now: string;
  coordinatorDiagnosis?: string;
}): string {
  const rootCause = extractTriageRootCause(params.trigger, params.failedBatch);
  const diagSuffix = params.coordinatorDiagnosis?.trim()
    ? ` Coordinator diagnosis: ${sanitizeTextForOrchestrator(params.coordinatorDiagnosis).slice(0, 240)}`
    : '';
  const summary = `Autonomous Coordinator triage reached ${params.attempts}/${params.maxAttempts} attempt(s) for "${params.trigger.workOrderId}" (v${params.trigger.revision}) without resolving ${params.trigger.kind} "${params.trigger.id}". Root cause: ${rootCause}${diagSuffix}`;
  const payloadAffected = Array.isArray(params.trigger.payload['affectedWorkOrders'])
    ? params.trigger.payload['affectedWorkOrders'].filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
    : [];
  const affectedWorkOrders = [
    ...new Set([
      params.trigger.workOrderId,
      ...payloadAffected,
      ...(params.failedBatch?.stagedSlugs ?? []),
    ]),
  ];
  const options = buildTriageEscalationOptions(params.trigger);
  requestHumanDecision(params.repoRoot, {
    workOrderId: params.trigger.workOrderId,
    affectedWorkOrders,
    reason: 'orchestrator_non_convergence',
    summary,
    options,
    now: params.now,
  });
  return summary;
}

/** Runs bounded autonomous Coordinator (O) triage for an open alert or scope escalation. */
export async function runAutonomousOrchestratorTriage(
  repoRoot: string,
  opts: {
    workOrderId: string;
    config?: CrucibleConfig;
    maxAttemptsPerRevision?: number;
    timeoutMs?: number;
    invokeFn?: AutonomousTriageInvokeFn;
    pmAdvisor?: PmAdvisor;
    env?: NodeJS.ProcessEnv;
    now?: string;
    cliPath?: string;
  },
): Promise<AutonomousTriageOutcome> {
  const root = normalizeWinPath(repoRoot);
  const env = opts.env ?? process.env;
  const now = opts.now ?? new Date().toISOString();
  const config = opts.config ?? (() => {
    try { return loadConfig(root, env); } catch { return DEFAULT_CONFIG; }
  })();
  const triggers = listPendingTriageTriggers(root, { workOrderId: opts.workOrderId });
  const trigger = triggers[0];
  if (!trigger) {
    return {
      workOrderId: opts.workOrderId,
      triggerId: '',
      triggerKind: 'product_quality_alert',
      status: 'skipped_no_trigger',
      attempt: 0,
      summary: 'No open alert or escalation awaiting triage.',
    };
  }

  const logicalView = getOrchestratorLogicalView(root, config);
  const failedBatch = withStateDb(root, (db) => {
    const payloadBatchId = typeof trigger.payload['integrationBatchId'] === 'string'
      ? trigger.payload['integrationBatchId'].trim()
      : '';
    const batchId = payloadBatchId || db.getOrchestratorItemBySlug(trigger.workOrderId)?.integrationBatchId || '';
    if (!batchId) return null;
    const b = db.getIntegrationBatch(batchId);
    if (!b || b.status !== 'FAILED') return null;
    const viewMatch = logicalView.integrationBatches?.find((vb) => vb.batchId === b.batchId);
    return {
      batchId: b.batchId,
      status: b.status,
      failureReason: b.failureReason,
      stagedSlugs: b.stagedSlugs,
      ...(viewMatch?.orphanedStagedSlugs?.length ? { orphanedStagedSlugs: viewMatch.orphanedStagedSlugs } : {}),
      triageAttempts: b.triageAttempts,
    } satisfies FailedBatchTriageContext;
  });

  const maxAttempts = Math.max(1, Math.trunc(opts.maxAttemptsPerRevision ?? DEFAULT_MAX_AUTO_TRIAGE_PER_REVISION));
  const modelSpec = config.models?.chat ?? {
    provider: 'agy' as const,
    model: 'gemini-4-neon-low',
    effort: 'low',
  };
  const reservation = reserveTriageAttempt(root, trigger, maxAttempts, now);
  if (reservation.kind === 'busy' || reservation.kind === 'closed') {
    return {
      workOrderId: trigger.workOrderId,
      triggerId: trigger.id,
      triggerKind: trigger.kind,
      status: 'skipped_no_trigger',
      attempt: 0,
      summary: reservation.kind === 'busy' ? 'Coordinator triage already claimed.' : 'Trigger already closed.',
    };
  }
  if (reservation.kind === 'exhausted') {
    const { priorCount } = reservation;
    const existingHreq = findOpenNonConvergenceRequest(root, trigger.workOrderId);
    const escalationSummary = existingHreq
      ? sanitizeTextForOrchestrator(String(parseJsonObject(existingHreq.payloadJson)['summary'] ?? `Already escalated (${existingHreq.id})`))
      : escalateTriageToHuman({
          repoRoot: root,
          trigger,
          failedBatch,
          attempts: priorCount,
          maxAttempts,
          now,
        });
    return {
      workOrderId: trigger.workOrderId,
      triggerId: trigger.id,
      triggerKind: trigger.kind,
      status: 'escalated_human',
      attempt: priorCount,
      summary: escalationSummary,
    };
  }

  const { claimId, attempt } = reservation;
  let claimStatus: 'FAILED' | 'COMPLETED' = 'FAILED';
  let claimDetail = 'Coordinator triage initialization failed.';
  let spanId: string | null = null;
  let t0 = Date.now();
  try {
    const originatingSessionId = resolveOriginatingChatSessionId(root, trigger.workOrderId, failedBatch);
    const advisor = opts.pmAdvisor ?? (opts.invokeFn ? undefined : productAdvisor({
      root, workOrderId: trigger.workOrderId, revision: trigger.revision, sessionId: originatingSessionId ?? null,
      essential: logicalView.essentialPurpose, env, config,
      timeoutMs: opts.timeoutMs ?? DEFAULT_AUTO_TRIAGE_TIMEOUT_MS,
    }));
    let pm = trigger.kind === 'product_quality_alert'
      ? await consultProductManager(root, trigger.id, now, advisor) : null;
    const current = withStateDb(root, db => {
      const wo = db.getWorkOrder(trigger.workOrderId);
      const open = db.getProtocolMessage(trigger.id)?.status === 'OPEN';
      const stale = !open || (wo && (wo.revision !== trigger.revision || wo.status === 'CANCELLED' || wo.status === 'MERGED'));
      const request = pm?.action === 'escalate' && db.listProtocolMessages({
        kind: 'human_decision_request', workOrderId: trigger.workOrderId, status: 'APPROVED',
      }).find(m => m.revision === trigger.revision && parseJsonObject(m.payloadJson)['pmDecisionId'] === pm?.id);
      const answer = request && db.listProtocolMessages({
        kind: 'human_decision', workOrderId: trigger.workOrderId, status: 'APPROVED',
      }).find(m => {
        const reply = parseJsonObject(m.payloadJson);
        return m.revision === trigger.revision && reply['requestId'] === request.id &&
          reply['approved'] === true && reply['requestRelayId'] === parseJsonObject(request.payloadJson)['pdmRelayId'] &&
          hasPdmReceipt(db, request) && hasPdmReceipt(db, m);
      });
      return { stale, answer };
    });
    if (current.stale) {
      claimStatus = 'COMPLETED';
      claimDetail = 'Trigger closed or superseded during PM consultation.';
      return { workOrderId: trigger.workOrderId, triggerId: trigger.id, triggerKind: trigger.kind,
        status: 'skipped_no_trigger', attempt, summary: claimDetail };
    }
    if (pm && current.answer) {
      const reply = sanitizeTextForOrchestrator(String(parseJsonObject(current.answer.payloadJson)['decisionSummary'] ?? ''));
      pm = { ...pm, action: 'replan', reason: 'PdM経由で人間の判断を受領しました。', instruction: reply };
    }
    if (pm?.action === 'escalate') {
      const summary = 'PM ' + pm.id + ' ' + pm.reason + ' ' + pm.instruction;
      if (!findOpenNonConvergenceRequest(root, trigger.workOrderId)) {
        requestHumanDecision(root, { workOrderId: trigger.workOrderId, pmDecisionId: pm.id, reason: 'orchestrator_non_convergence',
          summary, options: buildTriageEscalationOptions(trigger), now });
      }
      claimStatus = 'COMPLETED';
      claimDetail = summary;
      return { workOrderId: trigger.workOrderId, triggerId: trigger.id, triggerKind: trigger.kind,
        status: 'escalated_human', attempt, summary };
    }
    t0 = Date.now();
    const isolation = ensureOrchestratorIsolationEnv({
      repoRoot: root,
      cliPath: opts.cliPath ?? resolveDefaultCliPath(),
      ...(originatingSessionId ? { sessionId: originatingSessionId } : {}),
    });
    const prompt = buildAutonomousTriagePrompt({ trigger, logicalView, failedBatch, pm });
    spanId = startExecutionSpanSafe(root, {
      chatSessionId: originatingSessionId ?? null,
      workOrderId: trigger.workOrderId,
      revision: trigger.revision,
      actor: 'O',
      stage: 'coord_turn',
      model: modelSpec.model,
      detailSummary: `auto-triage ${trigger.id} (${attempt}/${maxAttempts})`,
    });
    const invoke = opts.invokeFn ?? defaultInvokeCoordinatorAgy;
    const res = await invoke({
      repoRoot: root,
      isolationDir: isolation.isolationDir,
      model: modelSpec.model,
      effort: modelSpec.effort,
      prompt,
      permissionAllowRules: isolation.mcpPermissionAllowRules,
      timeoutMs: opts.timeoutMs ?? DEFAULT_AUTO_TRIAGE_TIMEOUT_MS,
      env,
    });
    const durationMs = Math.max(0, Date.now() - t0);
    const usedModel = res.observedModel ?? modelSpec.model;
    const metrics = computeSpanUsage(usedModel, res.usage, config);

    const outcomeState = withStateDb(root, (db) => {
      const latestTrigger = db.getProtocolMessage(trigger.id);
      const openHumanReq = db.listProtocolMessages({
        kind: 'human_decision_request',
        status: 'OPEN',
      }).find((m) => {
        if (m.workOrderId === trigger.workOrderId) return true;
        const p = parseJsonObject(m.payloadJson);
        return Array.isArray(p['affectedWorkOrders']) && p['affectedWorkOrders'].includes(trigger.workOrderId);
      });
      if (latestTrigger?.status === 'RESOLVED') return 'resolved_tier2' as const;
      if (openHumanReq) return 'escalated_human' as const;
      return 'unresolved' as const;
    });
    const notice = pm && pm.action !== 'continue' ? 'PM ' + pm.id + ' ' + pm.reason + ' ' : '';
    const summary = notice + sanitizeTextForOrchestrator(res.text || `${outcomeState} (${trigger.id})`).slice(0, 240);
    claimStatus = outcomeState === 'unresolved' ? 'FAILED' : 'COMPLETED';
    claimDetail = `${outcomeState} (${trigger.id})`;

    if (outcomeState === 'unresolved' && attempt >= maxAttempts) {
      const escalationSummary = escalateTriageToHuman({
        repoRoot: root,
        trigger,
        failedBatch,
        attempts: attempt,
        maxAttempts,
        now,
        coordinatorDiagnosis: summary,
      });
      finishExecutionSpanSafe(root, spanId, {
        status: 'PASSED',
        durationMs,
        inputTokens: metrics.inputTokens,
        cachedTokens: metrics.cachedTokens,
        outputTokens: metrics.outputTokens,
        costJpy: metrics.costJpy,
        model: usedModel,
        detailSummary: `escalated_human (${trigger.id})`,
      });
      return {
        workOrderId: trigger.workOrderId,
        triggerId: trigger.id,
        triggerKind: trigger.kind,
        status: 'escalated_human',
        attempt,
        summary: escalationSummary,
      };
    }

    finishExecutionSpanSafe(root, spanId, {
      status: outcomeState === 'unresolved' ? 'FAILED' : 'PASSED',
      durationMs,
      inputTokens: metrics.inputTokens,
      cachedTokens: metrics.cachedTokens,
      outputTokens: metrics.outputTokens,
      costJpy: metrics.costJpy,
      model: usedModel,
      detailSummary: `${outcomeState} (${trigger.id})`,
    });
    return {
      workOrderId: trigger.workOrderId,
      triggerId: trigger.id,
      triggerKind: trigger.kind,
      status: outcomeState,
      attempt,
      summary,
    };
  } catch (err: unknown) {
    const durationMs = Math.max(0, Date.now() - t0);
    const msg = sanitizeTextForOrchestrator(err instanceof Error ? err.message : String(err)).slice(0, 200);
    claimStatus = 'FAILED';
    claimDetail = msg;
    if (attempt >= maxAttempts) {
      const escalationSummary = escalateTriageToHuman({
        repoRoot: root,
        trigger,
        failedBatch,
        attempts: attempt,
        maxAttempts,
        now,
        coordinatorDiagnosis: msg,
      });
      finishExecutionSpanSafe(root, spanId, {
        status: 'FAILED',
        durationMs,
        model: modelSpec.model,
        detailSummary: `escalated_human (${trigger.id}): ${msg}`.slice(0, 200),
      });
      return {
        workOrderId: trigger.workOrderId,
        triggerId: trigger.id,
        triggerKind: trigger.kind,
        status: 'escalated_human',
        attempt,
        summary: escalationSummary,
      };
    }
    finishExecutionSpanSafe(root, spanId, {
      status: 'FAILED',
      durationMs,
      model: modelSpec.model,
      detailSummary: msg,
    });
    return {
      workOrderId: trigger.workOrderId,
      triggerId: trigger.id,
      triggerKind: trigger.kind,
      status: 'unresolved',
      attempt,
      summary: msg,
    };
  } finally {
    try {
      withStateDb(root, (db) => db.finalizeLifecycleActionClaim(claimId, claimStatus, claimDetail.slice(0, 240), now));
    } catch { /* non-fatal claim finalize */ }
  }
}
