import { scopeIntent, logicalScopeChanges } from '../../governance/scope/scope-change.js';
import { projectWorkers } from '../../execution/workers/project-workers.js';
import * as readline from 'node:readline';
import { logicalQualityChanges } from '../../governance/ontology/quality-change.js';
import { assertSafeSessionId } from '../../intelligence/context/session-attachments.js';
import { searchChatSessionMemory } from '../../intelligence/context/chat-memory.js';
import { projectLogicalOntologyForOrchestrator } from '../../governance/ontology/ontology-catalog.js';
import { DEFAULT_CONFIG, isPlainObject, loadConfig } from '../../config.js';
import { retryPromoteIntegrationBatch } from '../integration/integration-batch.js';
import { searchKnowledgeForOrchestrator } from '../../intelligence/knowledge/knowledge-store.js';
import {
  DEFAULT_INSPECT_MCP_WAIT_MS,
  OrchestratorInspectionJobManager,
  runOrchestratorCapturePreset,
  runOrchestratorInspection,
  sanitizeInspectorTextForOrchestrator,
} from './orchestrator-inspector.js';
import {
  evaluateWorkOrderMicroScopeAdvisory,
  getOpenAlertsAndEscalationsForWorkOrder,
  getOrchestratorLogicalView,
  issueOrReviseWorkOrder,
  recordProductRuling,
  requestHumanDecision,
  sanitizeTextForOrchestrator,
  type OrchestratorLogicalWorkOrderView,
} from '../../governance/protocol/protocol-ledger.js';
import { withStateDb, type WorkOrderRecord } from '../../infrastructure/database/state-db.js';
import type { CrucibleConfig, TaskComplexity } from '../../types.js';
import {
  inspectSessionAttachments,
  sanitizeVisualSummaryForOrchestrator,
  type VisualInspectorDeps,
} from '../../verification/visual/visual-inspector.js';

export type ResearchMode = 'mixed' | 'external';

export interface OrchestratorMcpOptions {
  researchMode?: ResearchMode;
  sessionId?: string;
  env?: NodeJS.ProcessEnv;
  config?: CrucibleConfig;
  inspectFn?: typeof runOrchestratorInspection;
  captureFn?: typeof runOrchestratorCapturePreset;
  inspectionJobs?: OrchestratorInspectionJobManager;
  inspectSyncWaitMs?: number;
  inspectorDeps?: VisualInspectorDeps;
  retryBatchFn?: typeof retryPromoteIntegrationBatch;
}

export type OrchestratorMcpDeps = OrchestratorMcpOptions;

function resolveTrustedSessionId(options?: OrchestratorMcpOptions): string | undefined {
  const fromOpt = options?.sessionId?.trim();
  if (fromOpt) return fromOpt;
  const envSource = options?.env ?? process.env;
  const fromEnv = envSource['CRUCIBLE_CHAT_SESSION_ID']?.trim();
  return fromEnv || undefined;
}

function recordInspectionPoll(repoRoot: string, sessionId: string | undefined) {
  if (!sessionId) return;
  try {
    withStateDb(repoRoot, db => db.appendTaskEvent({ slug: 'chat-' + sessionId, eventType: 'coord_inspect_poll' }));
  } catch { /* Poll telemetry must never interrupt an inspection. */ }
}

function loadMcpConfigSafe(repoRoot: string, explicit?: CrucibleConfig): CrucibleConfig {
  if (explicit) return explicit;
  try {
    return loadConfig(repoRoot);
  } catch {
    return DEFAULT_CONFIG;
  }
}

function projectWorkOrderForO(wo: WorkOrderRecord): OrchestratorLogicalWorkOrderView {
  return {
    id: wo.id,
    revision: wo.revision,
    title: wo.title,
    purpose: wo.purpose,
    acceptanceCriteria: wo.acceptanceCriteria,
    domainIds: wo.domainIds,
    publicContracts: wo.publicContracts,
    dependsOn: wo.dependsOn,
    nonGoals: wo.nonGoals,
    attachmentIds: wo.attachmentIds,
    status: wo.status,
    rulingRef: wo.rulingRef,
    complexity: wo.complexity,
    ...(wo.workerProfile ? { workerProfile: wo.workerProfile } : {}),
    updatedAt: wo.updatedAt,
  };
}

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export const ORCHESTRATOR_MCP_SERVER_NAME = 'crucible-coord' as const;

export const ORCHESTRATOR_MCP_TOOLS: readonly McpToolDefinition[] = [
  {
    name: 'coord_request_scope_change',
    description: 'Request permanent write-scope additions for blocked tasks in this chat. An isolated inspector identifies exact existing files. Poll coord_inspect by inspectionId. Native human approval required. Check scopeChanges in coord_get_state.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['domain','slugs','request'],
      properties: { domain: { type: 'string' }, subscope: { type: 'string' },
        slugs: { type: 'array', items: { type: 'string' } }, request: { type: 'string' }, waitSeconds: { type: 'number' } } },
  },
  {
    name: 'coord_request_project_worker',
    description: 'Request a registered project worker for this chat by id. Only creates a VS Code approval card. Check projectWorkers in coord_get_state. Do not claim success until SUCCEEDED. Never request credentials or accept text approval.',
    inputSchema: { type: 'object', additionalProperties: false, properties: { id: { type: 'string' } }, required: ['id'] },
  },
  {
    name: 'coord_get_state',
    description: 'Before issuing tasks, use {section: "domains", domainId: "<id>"} for the compact logical subscope list, including test scopes. Follow nextOffset with offset until absent. Read the code-isolated logical project state: ESSENTIAL purpose, logical domains, auditBudgetPolicy (micro-task limits and evaluator ceiling), granularityFeedback (outcome-based Low first-pass rate, effort escalations, rework, integration failures, and verification/staging overhead ratio), availableWorkerProfiles (optional named worker profiles for explicit user overrides), provisioned chatWorktrees (logical counts only), active tasks, open ProductQualityAlerts, open ScopeEscalations, pending HumanDecisionRequests, decisions, review results, and integration outcomes.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        section: {
          type: 'string',
          enum: ['all', 'alerts', 'tasks', 'domains'],
          description: 'Optional view focus. Omit or use "all" for compact full state (openAlerts/escalations/pendingHumanDecisions appear first). Use "alerts" to read full openAlerts, openEscalations, pendingHumanDecisions, integrationBatches, and recentVerdicts without truncation.',
        },
        domainId: { type: 'string', minLength: 1, description: 'Exact domain ID for a focused subscope lookup. Implies section domains.' },
        offset: { type: 'integer', minimum: 0, description: 'Use nextOffset from a focused domain lookup with the same domainId.' },
        includeHistory: {
          type: 'boolean',
          description: 'When true, include full historical terminal workOrders and up to 30 rulings/verdicts/integrations. Defaults to false for compact responses.',
        },
      },
    },
  },
  {
    name: 'coord_propose_quality_change',
    description: 'Request a human-reviewed project quality change. Describe product intent, reason and acceptance conditions only. A read-only inspector prepares a concrete diff for purpose, existing logical domain contracts, rubrics, capture presets and visual comparisons. Human approval in VS Code is required. Only a native confirmation is valid. Poll RUNNING via coord_inspect({inspectionId}). Check qualityChanges in coord_get_state for status.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: {
        request: { type: 'string', minLength: 1, maxLength: 4000 },
        waitSeconds: { type: 'number', minimum: 0, maximum: 120 },
      },
      required: ['request'],
    },
  },
  {
    name: 'coord_inspect',
    description: 'Spawn strictly read-only Inspector(s) (R) via Crucible (M). When `attachmentIds` are provided, performs code-isolated visual verbalization and image-to-image difference summaries over session-owned opaque logical attachment IDs. Otherwise, inspects repository code, git/worktree state, tests, logs, or runtime evidence, returning ONLY sanitized logical summaries to the Coordinator while M delivers full evidence reports directly to the Human UI. For multiple independent questions, ALWAYS pass `questions: [...]` to fan out concurrently in one call (and continue waiting in parallel via `inspectionIds: [...]`). Pass `waitSeconds: 0` for non-blocking launch returning `status: "RUNNING"` handles immediately. Long-running inspections return `status: "RUNNING"` with `inspectionId`/`runningInspectionIds` so you can poll without hitting synchronous MCP timeouts.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        question: { type: 'string', description: 'Single question to inspect against the target workspace/evidence, or visual focus prompt when `attachmentIds` are provided.' },
        questions: {
          type: 'array',
          minItems: 1,
          maxItems: 8,
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              question: { type: 'string' },
              focusDomains: { type: 'array', items: { type: 'string' } },
            },
            required: ['question'],
          },
          description: 'Launch multiple independent read-only inspections concurrently in one call and wait for them in parallel.',
        },
        inspectionId: { type: 'string', description: 'Resume waiting for or collect results from an in-flight/completed long-running inspection previously returned with status "RUNNING".' },
        inspectionIds: {
          type: 'array',
          minItems: 1,
          maxItems: 16,
          items: { type: 'string' },
          description: 'Continue waiting in parallel for multiple running/completed inspection IDs previously returned by coord_inspect.',
        },
        waitSeconds: { type: 'number', minimum: 0, maximum: 120, description: 'Optional max seconds to wait in this MCP call before returning RUNNING handle(s) (0 = non-blocking launch, default 90, max 120).' },
        attachmentIds: { type: 'array', minItems: 1, items: { type: 'string' }, description: 'Ordered opaque logical attachment IDs owned by the current session for isolated visual verbalization/diffing.' },
        compare: { type: 'boolean', description: 'Explicitly request ordered image-to-image difference comparison when inspecting `attachmentIds`.' },
        sessionId: { type: 'string', description: 'Optional Crucible chat session ID (must match the bound MCP session when pinned).' },
        focusDomains: { type: 'array', items: { type: 'string' }, description: 'Optional logical domainIds to hint read-only focus areas.' },
      },
    },
  },
  {
    name: 'coord_search_knowledge',
    description: 'Search coordinator-audience knowledge cards, decisions, and tasks using zero-dependency FTS5 (no source code, paths, or implementation pitfalls).',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        query: { type: 'string', description: 'Logical topic or requirement query.' },
        limit: { type: 'number', description: 'Optional result limit (default 8).' },
      },
      required: ['query'],
    },
  },
  {
    name: 'coord_search_chat_history',
    description: 'Search earlier turns of the current chat session stored in SQLite FTS5 (sanitized logical dialogue only; no source code or file paths). Use after context rotation or to recall earlier agreements, constraints, or rejected options.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        query: { type: 'string', description: 'Keywords or topic from earlier turns in this chat session.' },
        limit: { type: 'number', minimum: 1, maximum: 10, description: 'Optional result limit (default 4, max 10).' },
      },
      required: ['query'],
    },
  },
  {
    name: 'coord_issue_task',
    description: 'Issue a new v1 Task or revise vN -> vN+1 using strictly logical domainIds and public contracts. Size each Task as an independently verifiable vertical slice: prefer 1 cohesive Task for small-to-medium work (uses the 1-worker fast path and avoids redundant review/staging overhead), and split oversized, multi-domain, or high-risk requests into parallel vertical slices staying within auditBudgetPolicy.maxBundleBytes. Consult coord_get_state().granularityFeedback to adapt sizing based on outcomes (Low first-pass rate, effort escalations, rework, integration failures, overhead ratio). Avoid horizontal splits across tightly coupled modules; omit dependsOn for parallel workers and set dependsOn only for sequential ordering. Crucible (M) deterministically resolves physical write scopes and updates the Q evaluation baseline atomically.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        id: { type: 'string', description: 'Lowercase kebab-case micro-Task ID (use distinct IDs such as <feature>-schema, <feature>-conduit, <feature>-ui when splitting multi-step or multi-domain work).' },
        title: { type: 'string' },
        purpose: { type: 'string' },
        acceptanceCriteria: { type: 'array', items: { type: 'string' }, description: '1-3 focused, independently verifiable acceptance criteria per micro-Task.' },
        domainIds: { type: 'array', items: { type: 'string' }, description: 'Preferably exactly 1 logical domainId per micro-Task; split cross-domain work into separate Tasks.' },
        fullDomainReason: { type: 'string', maxLength: 500, description: 'Explain why narrower subscopes cannot cover this task when requesting the entire domain. Use logical terms only.' },
        subscopeIds: { type: 'array', items: { type: 'string' }, description: 'Select the narrowest matching logical subscope IDs advertised by coord_get_state({section:"domains", domainId}).logicalDomains[].subscopes. A parent includes all descendants linked by parentId. Prefer matching leaves for independent work. Include project-tests when offered and unit test edits are required. Keep dependencies when correcting a rejected task.' },
        publicContracts: { type: 'array', items: { type: 'string' } },
        dependsOn: { type: 'array', items: { type: 'string' }, description: 'Omit for independent new tasks. Specify predecessor IDs only for required ordering. A same-domain correction keeps omitted dependencies. Use [] to remove them explicitly.' },
        nonGoals: { type: 'array', items: { type: 'string' } },
        attachmentIds: { type: 'array', items: { type: 'string' }, description: 'Session-owned opaque logical attachment IDs to bind to this Task.' },
        complexity: { type: 'string', enum: ['simple', 'standard', 'complex'] },
        workerProfile: { type: 'string', description: 'Optional named worker profile from coord_get_state().availableWorkerProfiles (e.g. "astra" for Codex GPT-6.3 Astra, "opus" for Claude Code Opus 5.6). Omit for the default Gemini Neon worker; set ONLY when the Human explicitly asks for a specific worker model/provider.' },
        affectedWorkOrders: { type: 'array', items: { type: 'string' } },
        sourceChatId: { type: 'string', description: 'Originating Crucible chat session ID for routing notifications.' },
      },
      required: ['id', 'title', 'purpose', 'acceptanceCriteria', 'domainIds'],
    },
  },
  {
    name: 'coord_record_decision',
    description: 'Record a Coordinator decision resolving a ProductQualityAlert or ScopeEscalation. Supports Tier 2 review triage (waiving excessive or out-of-ontology findings with `waivedFindings` + `approveWaivedCandidate`, requesting a fresh `zeroContext` free review, revising Tasks to spawn an alternative worker, or cancelling) and enforces Tier 3 human approval for purpose/governance/contract changes.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        triggerKind: { type: 'string', enum: ['product_quality_alert', 'scope_escalation', 'manual'] },
        triggerId: { type: 'string' },
        affectedWorkOrders: { type: 'array', items: { type: 'string' } },
        decisionSummary: { type: 'string' },
        rationale: { type: 'string' },
        criteriaUpdates: { type: 'array', items: { type: 'string' } },
        waivedFindings: {
          type: 'array',
          description: 'Non-essential or out-of-ontology review findings waived under Tier 2 authority (recorded into EvaluationBaseline so Q does not re-raise them).',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              findingId: { type: 'string' },
              reason: { type: 'string' },
            },
            required: ['reason'],
          },
        },
        approveWaivedCandidate: { type: 'boolean', description: 'When true with Tier 2 `waivedFindings`, approves the latest verified candidate directly into the merge gate (respecting manual merge policy).' },
        requestZeroContextReview: { type: 'boolean', description: 'When true, records a request to re-evaluate the artifact with an on-demand zero-context free review.' },
        retryBatchOnly: { type: 'boolean', description: 'When true (or when resolving a batch integration alert without revisions), preserves already-staged approved Tasks as STAGED instead of rewinding them to IMPL_QUEUED so `coord_retry_batch` can re-run batch verification/review.' },
        workOrderRevisions: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              id: { type: 'string' },
              title: { type: 'string' },
              purpose: { type: 'string' },
              acceptanceCriteria: { type: 'array', items: { type: 'string' } },
              domainIds: { type: 'array', items: { type: 'string' } },
              fullDomainReason: { type: 'string', maxLength: 500, description: 'Explain a change to whole-domain access in logical terms.' },
              subscopeIds: { type: 'array', items: { type: 'string' }, description: 'Omit to preserve the current write scope for a same-domain correction. Select advertised logical subscopes only for an intended change.' },
              publicContracts: { type: 'array', items: { type: 'string' } },
              dependsOn: { type: 'array', items: { type: 'string' }, description: 'Omit to preserve predecessors on same-domain corrections. Use [] only to remove existing dependencies.' },
              nonGoals: { type: 'array', items: { type: 'string' } },
              attachmentIds: { type: 'array', items: { type: 'string' } },
              complexity: { type: 'string', enum: ['simple', 'standard', 'complex'] },
              workerProfile: { type: 'string', description: 'Optional named worker profile from coord_get_state().availableWorkerProfiles (e.g. "astra", "opus"). Set ONLY when explicitly requested by the Human.' },
              affectedWorkOrders: { type: 'array', items: { type: 'string' } },
            },
            required: ['id', 'title', 'purpose', 'acceptanceCriteria', 'domainIds'],
          },
        },
        cancelWorkOrderIds: { type: 'array', items: { type: 'string' } },
        changesProductPurpose: { type: 'boolean' },
        changesGovernanceOrDomainBoundary: { type: 'boolean' },
        breakingContractOrGateWaiver: { type: 'boolean' },
        orchestratorNonConvergence: { type: 'boolean' },
        humanDecisionRef: { type: 'string' },
        autoRequestHuman: { type: 'boolean' },
      },
      required: ['triggerKind', 'affectedWorkOrders', 'decisionSummary', 'rationale'],
    },
  },
  {
    name: 'coord_request_human_decision',
    description: 'This records advice only. For a dirty dedicated chat worktree blocking integration, do not call this tool or overwrite the hold. Direct the user to the VS Code 差分を確認して統合を再開 button for a one-time reviewed restore and merge retry. Do not offer automatic discard via a text reply. Escalate a Tier 3 decision (product purpose change, governance/domain boundary change, breaking contract, or non-convergence) through PdM. The human must answer via Crucible: PdMの判断依頼に回答.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        workOrderId: { type: 'string' },
        affectedWorkOrders: { type: 'array', items: { type: 'string' } },
        reason: { type: 'string' },
        summary: { type: 'string' },
        options: { type: 'array', items: { type: 'string' } },
        guaranteesLost: { type: 'string' },
      },
      required: ['reason', 'summary', 'options'],
    },
  },
  {
    name: 'coord_capture',
    description: 'Run a deterministic project-configured capture preset from coord_get_state().availableCapturePresets against the active session worktree via Crucible (M). Captures media into an isolated runtime artifact directory, verifies workspace immutability, registers raster images as opaque logical attachmentIds (att_*), delivers the full image report directly to the Human UI, and optionally runs read-only visual verbalization when `question` is provided.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        presetId: { type: 'string', description: 'Capture preset ID advertised in coord_get_state().availableCapturePresets.' },
        question: { type: 'string', description: 'Optional visual inspection focus question to run over captured raster images.' },
        compare: { type: 'boolean', description: 'When true with multiple captured images and a question, explicitly compare images in order.' },
        sessionId: { type: 'string', description: 'Optional Crucible chat session ID (must match the bound MCP session when pinned).' },
      },
      required: ['presetId'],
    },
  },
  {
    name: 'coord_retry_batch',
    description: 'Retry integration verification, product review, and promotion for a FAILED or READY_TO_PROMOTE session integration batch without re-running already-staged workers. Resolve any OPEN ProductQualityAlert for the batch first via `coord_record_decision` with `retryBatchOnly: true`.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        batchId: { type: 'string', description: 'Optional integration batch ID from coord_get_state().integrationBatches; omit when the current session has a single retryable batch.' },
      },
    },
  },
];

/** Only the trusted launcher selects this profile. Tool arguments cannot elevate it. */
export function researchAllows(mode: ResearchMode | undefined, tool: string): boolean {
  return mode === undefined || (mode === 'mixed' && (tool === 'coord_get_state' || tool === 'coord_inspect'));
}

export const ORCHESTRATOR_MCP_TOOL_NAMES: readonly string[] = ORCHESTRATOR_MCP_TOOLS.map((tool) => tool.name);

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string };
}

const strArr = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];

function dispatchToolCall(
  repoRoot: string,
  name: string,
  args: Record<string, unknown>,
  options?: OrchestratorMcpOptions,
): unknown {
  const trustedSessionId = resolveTrustedSessionId(options);
  const resolvedConfig = loadMcpConfigSafe(repoRoot, options?.config);
  switch (name) {
    case 'coord_request_project_worker': {
      if (!trustedSessionId || typeof args['id'] !== 'string') throw Error('Bound chat and worker id required');
      return projectWorkers(repoRoot, trustedSessionId, args['id'])[0];
    }
    case 'coord_get_state': {
      if ('domainId' in args || 'offset' in args) {
        const id = args['domainId'];
        if (typeof id !== 'string' || !id.trim() || ('section' in args && args['section'] !== 'domains')) {
          throw new Error('Use a nonempty domainId with section "domains" for a focused scope lookup.');
        }
        const offset = 'offset' in args ? args['offset'] : 0;
        if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0) throw new Error('Invalid subscope offset.');
        // Use the same implementation-blind projection without loading work orders or chat history.
        const { domains } = projectLogicalOntologyForOrchestrator({
          repoRoot,
          ...(resolvedConfig.rules ? { config: resolvedConfig.rules } : {}),
          ...(resolvedConfig.paths?.tests ? { testsDir: resolvedConfig.paths.tests } : {}),
          ...(resolvedConfig.subsystems ? { subsystems: resolvedConfig.subsystems } : {}),
        });
        const domain = domains.find(d => d.id === id.trim());
        if (!domain) throw new Error('Unknown logical domain. Check domain IDs in coord_get_state({section:"domains"}).');
        const scopes = domain.subscopes ?? [];
        if (offset && offset >= scopes.length) throw new Error('Invalid subscope offset.');
        const subscopes: typeof scopes = [];
        const page = { logicalDomains: [{ id: domain.id, subscopes }], offset, total: scopes.length };
        // Leave room for the continuation marker and MCP wrapper. Never split a scope across pages.
        for (const scope of scopes.slice(offset)) {
          // Keep unusually verbose descriptions from hiding even the first ID.
          subscopes.push(scope.description.length > 800
            ? { ...scope, description: scope.description.slice(0, 800) + '...' }
            : scope);
          if (JSON.stringify(page, null, 2).length > 6000 && subscopes.length > 1) {
            subscopes.pop();
            return { ...page, nextOffset: offset + subscopes.length };
          }
        }
        return page;
      }
      const rawSection = typeof args['section'] === 'string' && args['section'].trim() ? args['section'].trim() : 'all';
      if (rawSection !== 'all' && rawSection !== 'alerts' && rawSection !== 'tasks' && rawSection !== 'domains') {
        throw new Error(`Invalid coord_get_state section "${rawSection}": expected "all", "alerts", "tasks", or "domains".`);
      }
      const includeHistory = args['includeHistory'] === true;
      const view = getOrchestratorLogicalView(
        repoRoot,
        resolvedConfig,
        trustedSessionId || includeHistory
          ? {
              ...(trustedSessionId ? { sessionId: trustedSessionId } : {}),
              ...(includeHistory ? { includeHistory: true } : {}),
            }
          : undefined,
      );
      const changes = trustedSessionId && (rawSection === 'alerts' || rawSection === 'all')
        ? logicalQualityChanges(repoRoot, trustedSessionId) : [];
      if (rawSection === 'alerts') {
        return {
          ...(changes.length ? { qualityChanges: changes } : {}),
          openAlerts: view.openAlerts,
          openEscalations: view.openEscalations,
          pendingHumanDecisions: view.pendingHumanDecisions,
          ...(view.integrationBatches ? { integrationBatches: view.integrationBatches } : {}),
          recentVerdicts: view.recentVerdicts,
        };
      }
      if (rawSection === 'tasks') {
        return {
          chatWorktrees: view.chatWorktrees,
          ...(view.integrationBatches ? { integrationBatches: view.integrationBatches } : {}),
          workOrders: view.workOrders,
          ...(view.sessionAttachments !== undefined ? { sessionAttachments: view.sessionAttachments } : {}),
        };
      }
      if (rawSection === 'domains') {
        return {
          essentialPurpose: view.essentialPurpose,
          logicalDomains: view.logicalDomains,
          auditBudgetPolicy: view.auditBudgetPolicy,
          ...(view.availableWorkerProfiles ? { availableWorkerProfiles: view.availableWorkerProfiles } : {}),
          ...(view.granularityFeedback ? { granularityFeedback: view.granularityFeedback } : {}),
        };
      }
      const workers = trustedSessionId ? projectWorkers(repoRoot, trustedSessionId) : [];
      const scopes = trustedSessionId ? logicalScopeChanges(repoRoot, trustedSessionId) : [];
      return { ...view, ...(scopes.length ? { scopeChanges: scopes } : {}), ...(changes.length ? { qualityChanges: changes } : {}), ...(workers.length ? { projectWorkers: workers } : {}) };
    }
    case 'coord_search_knowledge': {
      const query = typeof args['query'] === 'string' ? args['query'] : '';
      const limit = typeof args['limit'] === 'number' && Number.isFinite(args['limit']) ? args['limit'] : undefined;
      return searchKnowledgeForOrchestrator(repoRoot, { text: query, ...(limit !== undefined ? { limit } : {}) });
    }
    case 'coord_search_chat_history': {
      const query = typeof args['query'] === 'string' ? args['query'] : '';
      const limit = typeof args['limit'] === 'number' && Number.isFinite(args['limit']) ? args['limit'] : undefined;
      if (!trustedSessionId) {
        return { sessionId: null, query, hits: [] };
      }
      return searchChatSessionMemory(repoRoot, {
        sessionId: trustedSessionId,
        query,
        ...(limit !== undefined ? { limit } : {}),
        coordinatorMode: true,
      });
    }
    case 'coord_issue_task': {
      const rawComp = args['complexity'];
      const complexity: TaskComplexity | undefined =
        rawComp === 'simple' || rawComp === 'standard' || rawComp === 'complex' ? rawComp : undefined;
      const rawSourceChatId = typeof args['sourceChatId'] === 'string' ? args['sourceChatId'].trim() : '';
      if (trustedSessionId && rawSourceChatId && rawSourceChatId !== trustedSessionId) {
        throw new Error(`Cannot issue task for sourceChatId "${rawSourceChatId}" from bound chat session "${trustedSessionId}".`);
      }
      const effectiveSourceChatId = trustedSessionId ?? (rawSourceChatId || undefined);
      const fullDomainReason = typeof args['fullDomainReason'] === 'string' ? args['fullDomainReason'].trim() : '';
      if (fullDomainReason.length > 500) throw new Error('Keep fullDomainReason within 500 characters.');
      const res = issueOrReviseWorkOrder(repoRoot, {
        id: String(args['id'] ?? ''),
        title: String(args['title'] ?? ''),
        purpose: String(args['purpose'] ?? ''),
        acceptanceCriteria: strArr(args['acceptanceCriteria']),
        domainIds: strArr(args['domainIds']),
        coordinatorScope: { fullDomainReason },
        ...(Array.isArray(args['subscopeIds']) ? { subscopeIds: strArr(args['subscopeIds']) } : {}),
        ...(Array.isArray(args['publicContracts']) ? { publicContracts: strArr(args['publicContracts']) } : {}),
        ...(Array.isArray(args['dependsOn']) ? { dependsOn: strArr(args['dependsOn']) } : {}),
        ...(Array.isArray(args['nonGoals']) ? { nonGoals: strArr(args['nonGoals']) } : {}),
        ...(Array.isArray(args['attachmentIds']) ? { attachmentIds: strArr(args['attachmentIds']) } : {}),
        ...(Array.isArray(args['affectedWorkOrders']) ? { affectedWorkOrders: strArr(args['affectedWorkOrders']) } : {}),
        ...(trustedSessionId ? { sessionId: trustedSessionId } : {}),
        ...(effectiveSourceChatId ? { sourceChatId: effectiveSourceChatId } : {}),
        ...(complexity ? { complexity } : {}),
        ...(typeof args['workerProfile'] === 'string' || args['workerProfile'] === null ? { workerProfile: args['workerProfile'] as string | null } : {}),
        config: resolvedConfig,
      });
      const scopeSizeAdvisory = evaluateWorkOrderMicroScopeAdvisory(res.workOrder);
      return {
        workOrder: projectWorkOrderForO(res.workOrder),
        baselineId: res.baselineMessage.id,
        baselineHash: res.workOrder.baselineHash,
        invalidatedSiblings: res.invalidatedSiblings,
        ...(scopeSizeAdvisory ? { scopeSizeAdvisory } : {}),
      };
    }
    case 'coord_record_decision': {
      const triggerKind = args['triggerKind'];
      if (triggerKind !== 'product_quality_alert' && triggerKind !== 'scope_escalation' && triggerKind !== 'manual') {
        throw new Error(`Invalid triggerKind: ${String(triggerKind)}`);
      }
      const rawRevisions = Array.isArray(args['workOrderRevisions']) ? args['workOrderRevisions'] : [];
      const workOrderRevisions = rawRevisions.filter(isPlainObject).map((r) => {
        const fullDomainReason = typeof r['fullDomainReason'] === 'string' ? r['fullDomainReason'].trim() : '';
        if (fullDomainReason.length > 500) throw new Error('Keep fullDomainReason within 500 characters.');
        const rc = r['complexity'];
        const complexity: TaskComplexity | undefined =
          rc === 'simple' || rc === 'standard' || rc === 'complex' ? rc : undefined;
        return {
          id: String(r['id'] ?? ''),
          title: String(r['title'] ?? ''),
          purpose: String(r['purpose'] ?? ''),
          acceptanceCriteria: strArr(r['acceptanceCriteria']),
          domainIds: strArr(r['domainIds']),
          coordinatorScope: { fullDomainReason },
          ...(Array.isArray(r['subscopeIds']) ? { subscopeIds: strArr(r['subscopeIds']) } : {}),
          ...(Array.isArray(r['publicContracts']) ? { publicContracts: strArr(r['publicContracts']) } : {}),
          ...(Array.isArray(r['dependsOn']) ? { dependsOn: strArr(r['dependsOn']) } : {}),
          ...(Array.isArray(r['nonGoals']) ? { nonGoals: strArr(r['nonGoals']) } : {}),
          ...(Array.isArray(r['attachmentIds']) ? { attachmentIds: strArr(r['attachmentIds']) } : {}),
          ...(Array.isArray(r['affectedWorkOrders']) ? { affectedWorkOrders: strArr(r['affectedWorkOrders']) } : {}),
          ...(complexity ? { complexity } : {}),
          ...(typeof r['workerProfile'] === 'string' || r['workerProfile'] === null ? { workerProfile: r['workerProfile'] as string | null } : {}),
        };
      });
      const rawWaived = Array.isArray(args['waivedFindings']) ? args['waivedFindings'] : [];
      const waivedFindings = rawWaived.filter(isPlainObject).map((w) => ({
        ...(typeof w['findingId'] === 'string' && w['findingId'].trim() ? { findingId: w['findingId'].trim() } : {}),
        reason: String(w['reason'] ?? ''),
      }));
      const res = recordProductRuling(repoRoot, {
        triggerKind,
        ...(typeof args['triggerId'] === 'string' ? { triggerId: args['triggerId'] } : {}),
        affectedWorkOrders: strArr(args['affectedWorkOrders']),
        decisionSummary: String(args['decisionSummary'] ?? ''),
        rationale: String(args['rationale'] ?? ''),
        ...(Array.isArray(args['criteriaUpdates']) ? { criteriaUpdates: strArr(args['criteriaUpdates']) } : {}),
        ...(waivedFindings.length > 0 ? { waivedFindings } : {}),
        ...(typeof args['approveWaivedCandidate'] === 'boolean' ? { approveWaivedCandidate: args['approveWaivedCandidate'] } : {}),
        ...(typeof args['requestZeroContextReview'] === 'boolean' ? { requestZeroContextReview: args['requestZeroContextReview'] } : {}),
        ...(typeof args['retryBatchOnly'] === 'boolean' ? { retryBatchOnly: args['retryBatchOnly'] } : {}),
        ...(workOrderRevisions.length > 0 ? { workOrderRevisions } : {}),
        ...(Array.isArray(args['cancelWorkOrderIds']) ? { cancelWorkOrderIds: strArr(args['cancelWorkOrderIds']) } : {}),
        ...(typeof args['changesProductPurpose'] === 'boolean' ? { changesProductPurpose: args['changesProductPurpose'] } : {}),
        ...(typeof args['changesGovernanceOrDomainBoundary'] === 'boolean' ? { changesGovernanceOrDomainBoundary: args['changesGovernanceOrDomainBoundary'] } : {}),
        ...(typeof args['breakingContractOrGateWaiver'] === 'boolean' ? { breakingContractOrGateWaiver: args['breakingContractOrGateWaiver'] } : {}),
        ...(typeof args['orchestratorNonConvergence'] === 'boolean' ? { orchestratorNonConvergence: args['orchestratorNonConvergence'] } : {}),
        ...(typeof args['humanDecisionRef'] === 'string' ? { humanDecisionRef: args['humanDecisionRef'] } : {}),
        ...(typeof args['autoRequestHuman'] === 'boolean' ? { autoRequestHuman: args['autoRequestHuman'] } : {}),
        ...(trustedSessionId ? { sessionId: trustedSessionId } : {}),
        config: resolvedConfig,
      });
      return {
        ruling: res.ruling,
        revisedWorkOrders: res.revisedWorkOrders.map(projectWorkOrderForO),
        cancelledWorkOrders: res.cancelledWorkOrders,
        resolvedTriggerId: res.resolvedTriggerId,
        ...(res.preservedStagedWorkOrders?.length ? { preservedStagedWorkOrders: res.preservedStagedWorkOrders } : {}),
        ...(res.retryableBatchIds?.length ? { retryableBatchIds: res.retryableBatchIds } : {}),
        ...(res.cancelledStagedWarnings?.length ? { cancelledStagedWarnings: res.cancelledStagedWarnings } : {}),
      };
    }
    case 'coord_request_human_decision':
      return requestHumanDecision(repoRoot, {
        ...(typeof args['workOrderId'] === 'string' ? { workOrderId: args['workOrderId'] } : {}),
        ...(Array.isArray(args['affectedWorkOrders']) ? { affectedWorkOrders: strArr(args['affectedWorkOrders']) } : {}),
        reason: String(args['reason'] ?? ''),
        summary: String(args['summary'] ?? ''),
        options: strArr(args['options']),
        ...(typeof args['guaranteesLost'] === 'string' ? { guaranteesLost: args['guaranteesLost'] } : {}),
      });
    case 'coord_propose_quality_change':
    case 'coord_inspect':
      throw new Error('coord_inspect requires asynchronous dispatch (handleMcpJsonRpcRequestAsync / runOrchestratorMcpServer).');
    case 'coord_capture':
      throw new Error('coord_capture requires asynchronous dispatch (handleMcpJsonRpcRequestAsync / runOrchestratorMcpServer).');
    case 'coord_retry_batch':
      throw new Error('coord_retry_batch requires asynchronous dispatch (handleMcpJsonRpcRequestAsync / runOrchestratorMcpServer).');
    default:
      throw new Error(`Unknown ${ORCHESTRATOR_MCP_SERVER_NAME} MCP tool: "${name}".`);
  }
}

/** Pure JSON-RPC 2.0 handler for the zero-dependency `crucible-coord` stdio MCP server. */
export function handleMcpJsonRpcRequest(
  repoRoot: string,
  msg: unknown,
  options?: OrchestratorMcpOptions,
): JsonRpcResponse | null {
  if (!isPlainObject(msg) || typeof msg['method'] !== 'string') {
    return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid JSON-RPC request.' } };
  }
  const hasId = Object.prototype.hasOwnProperty.call(msg, 'id');
  const id = (typeof msg['id'] === 'string' || typeof msg['id'] === 'number' ? msg['id'] : null);
  const method = msg['method'];

  if (method === 'notifications/initialized' || (!hasId && method.startsWith('notifications/'))) {
    return null;
  }
  if (method === 'initialize') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: ORCHESTRATOR_MCP_SERVER_NAME, version: '0.3.0' },
      },
    };
  }
  if (method === 'ping') {
    return { jsonrpc: '2.0', id, result: {} };
  }
  if (method === 'tools/list') {
    return { jsonrpc: '2.0', id, result: { tools: ORCHESTRATOR_MCP_TOOLS.filter(t => researchAllows(options?.researchMode, t.name)) } };
  }
  if (method === 'tools/call') {
    const params = isPlainObject(msg['params']) ? msg['params'] : {};
    const name = typeof params['name'] === 'string' ? params['name'] : '';
    const args = isPlainObject(params['arguments']) ? params['arguments'] : {};
    try {
      if (!researchAllows(options?.researchMode, name) || (options?.researchMode && !resolveTrustedSessionId(options))) {
        throw Error('Tool unavailable for this research session.');
      }
      const data = dispatchToolCall(repoRoot, name, args, options);
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
          isError: false,
        },
      };
    } catch (err: unknown) {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }],
          isError: true,
        },
      };
    }
  }
  return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } };
}

/** Async JSON-RPC 2.0 handler supporting `coord_inspect` (both visual attachment verbalization and read-only workspace inspection) while delegating sync tools to `handleMcpJsonRpcRequest`. */
export async function handleMcpJsonRpcRequestAsync(
  repoRoot: string,
  msg: unknown,
  options?: OrchestratorMcpOptions,
): Promise<JsonRpcResponse | null> {
  if (isPlainObject(msg) && msg['method'] === 'tools/call') {
    const params = isPlainObject(msg['params']) ? msg['params'] : {};
    const name = typeof params['name'] === 'string' ? params['name'] : '';
    if (!researchAllows(options?.researchMode, name) || (options?.researchMode && !resolveTrustedSessionId(options))) {
      return handleMcpJsonRpcRequest(repoRoot, msg, options);
    }
    if (options?.researchMode === 'mixed' && name === 'coord_inspect') {
      const args = isPlainObject(params['arguments']) ? params['arguments'] : {};
      if (Object.keys(args).some(k => !['question','questions','inspectionId','inspectionIds','focusDomains','waitSeconds','sessionId'].includes(k))) {
        return { jsonrpc:'2.0', id:typeof msg['id'] === 'string' || typeof msg['id'] === 'number' ? msg['id'] : null,
          error:{ code:-32602, message:'Mixed research only supports read-only project questions and polling.' } };
      }
      const inspect = options.inspectFn ?? runOrchestratorInspection;
      options = { ...options, inspectFn: input => inspect({ ...input, fileReadsOnly: true }) };
    }
    if (name === 'coord_retry_batch') {
      const id = typeof msg['id'] === 'string' || typeof msg['id'] === 'number' ? msg['id'] : null;
      const args = isPlainObject(params['arguments']) ? params['arguments'] : {};
      const trustedSessionId = resolveTrustedSessionId(options);
      const rawBatchId = typeof args['batchId'] === 'string' && args['batchId'].trim() ? args['batchId'].trim() : undefined;
      try {
        const target = withStateDb(repoRoot, (db) => {
          if (rawBatchId) {
            const found = db.getIntegrationBatch(rawBatchId);
            if (!found) {
              throw new Error(`Integration batch not found: "${rawBatchId}".`);
            }
            if (trustedSessionId && found.chatSessionId !== trustedSessionId) {
              throw new Error(`Cross-session batch retry denied for batch "${rawBatchId}" from bound chat session "${trustedSessionId}".`);
            }
            return {
              batch: found,
              memberSlugs: db.listOrchestratorItems({ includeTerminal: true })
                .filter((it) => it.integrationBatchId === found.batchId && it.stage !== 'DISCARDED')
                .map((it) => it.slug),
            };
          }
          if (!trustedSessionId) {
            throw new Error('coord_retry_batch requires batchId when no trusted chat session is bound.');
          }
          const retryable = db.listIntegrationBatches({ chatSessionId: trustedSessionId, includeTerminal: true })
            .filter((b) => b.status === 'FAILED' || b.status === 'READY_TO_PROMOTE');
          if (retryable.length === 0) {
            throw new Error(`No FAILED or READY_TO_PROMOTE integration batch found for session "${trustedSessionId}".`);
          }
          if (retryable.length > 1) {
            throw new Error(`Multiple retryable integration batches found (${retryable.map((b) => b.batchId).join(', ')}); pass an explicit batchId.`);
          }
          const found = retryable[0]!;
          return {
            batch: found,
            memberSlugs: db.listOrchestratorItems({ includeTerminal: true })
              .filter((it) => it.integrationBatchId === found.batchId && it.stage !== 'DISCARDED')
              .map((it) => it.slug),
          };
        });

        const checkedSlugs = [...new Set([...target.batch.stagedSlugs, ...target.memberSlugs])];
        const openAlertIds = new Set<string>();
        const openEscalationIds = new Set<string>();
        for (const slug of checkedSlugs) {
          const open = getOpenAlertsAndEscalationsForWorkOrder(repoRoot, slug);
          for (const a of open.alerts) openAlertIds.add(a.id);
          for (const e of open.escalations) openEscalationIds.add(e.id);
        }
        if (openAlertIds.size > 0 || openEscalationIds.size > 0) {
          const ids = [...openAlertIds, ...openEscalationIds].join(', ');
          throw new Error(`Cannot retry integration batch "${target.batch.batchId}" while OPEN alert(s)/escalation(s) remain (${ids}). Resolve via coord_record_decision({ ..., retryBatchOnly: true }) first.`);
        }

        const retryFn = options?.retryBatchFn ?? retryPromoteIntegrationBatch;
        const res = await retryFn(repoRoot, target.batch.batchId, {
          ...(options?.config ? { config: options.config } : {}),
          ...(options?.env ? { env: options.env } : {}),
        });
        const logicalPayload = (() => {
          if (res.outcome === 'PROMOTED') {
            return {
              outcome: res.outcome,
              batchId: res.batch.batchId,
              status: res.batch.status,
              promotedSlugs: res.promotedSlugs,
            };
          }
          if (res.outcome === 'READY_TO_PROMOTE') {
            return {
              outcome: res.outcome,
              batchId: res.batch.batchId,
              status: res.batch.status,
              dirtyFileCount: res.dirtyFiles.length,
              summary: sanitizeTextForOrchestrator(res.error),
            };
          }
          if (res.outcome === 'INTEGRATION_FAILED') {
            return {
              outcome: res.outcome,
              batchId: res.batch.batchId,
              status: res.batch.status,
              phase: res.phase,
              failureSummary: sanitizeTextForOrchestrator(res.failureReason),
            };
          }
          if (res.outcome === 'STAGED') {
            return {
              outcome: res.outcome,
              batchId: res.batch.batchId,
              status: res.batch.status,
              stagedCount: res.stagedCount,
              totalCount: res.totalCount,
            };
          }
          return {
            outcome: res.outcome,
            batchId: res.batch?.batchId ?? target.batch.batchId,
            status: res.batch?.status ?? target.batch.status,
            error: sanitizeTextForOrchestrator(res.error),
            ...(res.recoverable !== undefined ? { recoverable: res.recoverable } : {}),
          };
        })();
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(logicalPayload, null, 2) }],
            isError: false,
          },
        };
      } catch (err: unknown) {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: sanitizeTextForOrchestrator(err instanceof Error ? err.message : String(err)) }],
            isError: true,
          },
        };
      }
    }
    if (name === 'coord_capture') {
      const id = typeof msg['id'] === 'string' || typeof msg['id'] === 'number' ? msg['id'] : null;
      const args = isPlainObject(params['arguments']) ? params['arguments'] : {};
      const trustedSessionId = resolveTrustedSessionId(options);
      const argSessionId = typeof args['sessionId'] === 'string' && args['sessionId'].trim()
        ? args['sessionId'].trim()
        : undefined;
      const presetId = typeof args['presetId'] === 'string' ? args['presetId'].trim() : '';
      const question = typeof args['question'] === 'string' && args['question'].trim()
        ? args['question'].trim()
        : undefined;
      try {
        if (trustedSessionId && argSessionId && argSessionId !== trustedSessionId) {
          throw new Error('Cross-session sessionId override is denied for coord_capture.');
        }
        if (!presetId) {
          throw new Error('coord_capture requires a non-empty presetId.');
        }
        const effectiveSessionId = trustedSessionId ?? argSessionId;
        const captureFn = options?.captureFn ?? runOrchestratorCapturePreset;
        const config = loadMcpConfigSafe(repoRoot, options?.config);
        const res = await captureFn({
          repoRoot,
          presetId,
          config,
          ...(effectiveSessionId ? { sessionId: effectiveSessionId } : {}),
          ...(question ? { question } : {}),
          ...(args['compare'] === true ? { compare: true } : {}),
          ...(options?.env ? { env: options.env } : {}),
        });
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(res.logical, null, 2) }],
            isError: false,
          },
        };
      } catch (err: unknown) {
        const rawMsg = err instanceof Error ? err.message : String(err);
        const safeMsg = sanitizeInspectorTextForOrchestrator(rawMsg) || 'Capture failed.';
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: safeMsg }],
            isError: true,
          },
        };
      }
    }
    const scope = name === 'coord_request_scope_change';
    if (scope || name === 'coord_inspect' || name === 'coord_propose_quality_change') {
      const proposal = scope || name === 'coord_propose_quality_change';
      const id = typeof msg['id'] === 'string' || typeof msg['id'] === 'number' ? msg['id'] : null;
      const args = isPlainObject(params['arguments']) ? params['arguments'] : {};
      const trustedSessionId = resolveTrustedSessionId(options);
      const argSessionId = typeof args['sessionId'] === 'string' && args['sessionId'].trim()
        ? args['sessionId'].trim()
        : undefined;
      const argInspectionId = typeof args['inspectionId'] === 'string' && args['inspectionId'].trim()
        ? args['inspectionId'].trim()
        : undefined;
      const hasInspectionIds = args['inspectionIds'] !== undefined;
      const hasQuestions = args['questions'] !== undefined;
      const waitSeconds = typeof args['waitSeconds'] === 'number' && Number.isFinite(args['waitSeconds'])
        ? args['waitSeconds']
        : undefined;
      const waitMs = waitSeconds !== undefined
        ? (waitSeconds <= 0 ? 0 : Math.max(10, Math.min(120_000, Math.floor(waitSeconds * 1000))))
        : (options?.inspectSyncWaitMs ?? DEFAULT_INSPECT_MCP_WAIT_MS);
      const attachmentIds = strArr(args['attachmentIds']);
      const text = args[proposal ? 'request' : 'question'];
      const question = typeof text === 'string' ? text.trim() : '';
      try {
        if (proposal) {
          assertSafeSessionId(trustedSessionId);
          if (Object.keys(args).some(key => key !== 'request' && key !== 'waitSeconds' && !(scope && ['domain','subscope','slugs'].includes(key))) ||
              !question || question.length > 4000) {
            throw Error('Supply only a product-level request (1–4000 characters) and optional waitSeconds.');
          }
        }
        if (trustedSessionId && argSessionId && argSessionId !== trustedSessionId) {
          throw new Error('Cross-session sessionId override is denied for coord_inspect.');
        }
        if (hasInspectionIds) {
          if (attachmentIds.length > 0 || argInspectionId || question || hasQuestions) {
            throw new Error('coord_inspect cannot combine inspectionIds with attachmentIds, inspectionId, question, or questions.');
          }
          if (!Array.isArray(args['inspectionIds']) || args['inspectionIds'].length === 0) {
            throw new Error('coord_inspect inspectionIds must be a non-empty array of strings.');
          }
          const inspectionIds = strArr(args['inspectionIds']);
          if (inspectionIds.length !== args['inspectionIds'].length) {
            throw new Error('coord_inspect inspectionIds must contain only non-empty strings.');
          }
          const jobManager = options?.inspectionJobs ?? new OrchestratorInspectionJobManager();
          const batchRes = await jobManager.pollManyOrWait({
            repoRoot,
            inspectionIds,
            ...(trustedSessionId ? { trustedSessionId } : {}),
            waitMs,
          });
          recordInspectionPoll(repoRoot, trustedSessionId);
          return {
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: JSON.stringify(batchRes, null, 2) }],
              isError: false,
            },
          };
        }
        if (hasQuestions) {
          if (attachmentIds.length > 0 || argInspectionId || question) {
            throw new Error('coord_inspect cannot combine questions with attachmentIds, inspectionId, or question.');
          }
          if (!Array.isArray(args['questions']) || args['questions'].length === 0) {
            throw new Error('coord_inspect questions must be a non-empty array of objects.');
          }
          const requests: Array<{ question: string; focusDomains?: string[] }> = [];
          for (let i = 0; i < args['questions'].length; i += 1) {
            const entry = args['questions'][i];
            if (!isPlainObject(entry) || typeof entry['question'] !== 'string' || !entry['question'].trim()) {
              throw new Error(`coord_inspect questions[${i}] must be an object with a non-empty string question.`);
            }
            const focusDomains = Array.isArray(entry['focusDomains']) ? strArr(entry['focusDomains']) : undefined;
            requests.push({
              question: entry['question'].trim(),
              ...(focusDomains && focusDomains.length > 0 ? { focusDomains } : {}),
            });
          }
          const effectiveSessionId = trustedSessionId ?? argSessionId;
          const inspectFn = options?.inspectFn ?? runOrchestratorInspection;
          const jobManager = options?.inspectionJobs ?? new OrchestratorInspectionJobManager();
          const batchRes = await jobManager.startManyOrWait({
            repoRoot,
            requests,
            waitMs,
            inspectFn,
            ...(effectiveSessionId ? { sessionId: effectiveSessionId } : {}),
            ...(options?.config ? { config: options.config } : {}),
          });
          return {
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: JSON.stringify(batchRes, null, 2) }],
              isError: false,
            },
          };
        }
        if (argInspectionId) {
          if (attachmentIds.length > 0) {
            throw new Error('coord_inspect cannot combine inspectionId with attachmentIds.');
          }
          const jobManager = options?.inspectionJobs ?? new OrchestratorInspectionJobManager();
          const polled = await jobManager.pollOrWait({
            repoRoot,
            inspectionId: argInspectionId,
            ...(trustedSessionId ? { trustedSessionId } : {}),
            waitMs,
          });
          recordInspectionPoll(repoRoot, trustedSessionId);
          const payload = polled.state === 'completed' ? polled.logical : polled.running;
          return {
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
              isError: false,
            },
          };
        }
        if (attachmentIds.length > 0) {
          if (!trustedSessionId) {
            throw new Error('coord_inspect with attachmentIds requires a trusted sessionId bound to the current coordinator session.');
          }
          const config = loadMcpConfigSafe(repoRoot, options?.config);
          const env = options?.env ?? process.env;
          const visualResult = await inspectSessionAttachments(
            repoRoot,
            {
              sessionId: trustedSessionId,
              attachmentIds,
              ...(question ? { question } : {}),
              ...(args['compare'] === true ? { compare: true } : {}),
              config,
              env,
            },
            options?.inspectorDeps,
          );
          return {
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: JSON.stringify(visualResult, null, 2) }],
              isError: false,
            },
          };
        }
        if (!question) {
          throw new Error('coord_inspect requires either non-empty attachmentIds, inspectionId, or a non-empty question.');
        }
        const effectiveSessionId = trustedSessionId ?? argSessionId;
        const inspectFn = options?.inspectFn ?? runOrchestratorInspection;
        const jobManager = options?.inspectionJobs ?? new OrchestratorInspectionJobManager();
        const started = await jobManager.startOrWait({
          repoRoot,
          ...(scope ? { scopeDraft: scopeIntent(repoRoot, trustedSessionId!, args) } : proposal ? { qualityDraft: true } : {}),
          question,
          waitMs,
          inspectFn,
          ...(effectiveSessionId ? { sessionId: effectiveSessionId } : {}),
          ...(Array.isArray(args['focusDomains']) ? { focusDomains: strArr(args['focusDomains']) } : {}),
          ...(options?.config ? { config: options.config } : {}),
        });
        const payload = started.state === 'completed' ? started.result.logical : started.running;
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
            isError: false,
          },
        };
      } catch (err: unknown) {
        const rawMsg = err instanceof Error ? err.message : String(err);
        const safeMsg = attachmentIds.length > 0
          ? sanitizeVisualSummaryForOrchestrator(rawMsg, [repoRoot]) || 'Visual inspection failed.'
          : sanitizeInspectorTextForOrchestrator(rawMsg) || 'Inspection failed.';
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: safeMsg }],
            isError: true,
          },
        };
      }
    }
  }
  return handleMcpJsonRpcRequest(repoRoot, msg, options);
}

/** Runs the zero-dependency newline-delimited JSON-RPC stdio MCP server loop for Orchestrator (O). */
export async function runOrchestratorMcpServer(repoRoot: string, options?: OrchestratorMcpOptions): Promise<void> {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  const pending = new Set<Promise<void>>();
  const jobManager = options?.inspectionJobs ?? new OrchestratorInspectionJobManager();
  const serverOptions: OrchestratorMcpOptions = { ...options, inspectionJobs: jobManager };
  const writeLine = (res: JsonRpcResponse): void => {
    process.stdout.write(`${JSON.stringify(res)}\n`);
  };
  await new Promise<void>((resolve) => {
    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        writeLine({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
        return;
      }
      const task = handleMcpJsonRpcRequestAsync(repoRoot, parsed, serverOptions)
        .then((res) => {
          if (res !== null) writeLine(res);
        })
        .catch((err: unknown) => {
          const reqId = isPlainObject(parsed) && (typeof parsed['id'] === 'string' || typeof parsed['id'] === 'number')
            ? parsed['id']
            : null;
          writeLine({
            jsonrpc: '2.0',
            id: reqId,
            error: { code: -32603, message: err instanceof Error ? err.message : String(err) },
          });
        })
        .finally(() => {
          pending.delete(task);
        });
      pending.add(task);
    });
    rl.on('close', () => {
      void Promise.allSettled([...pending]).then(() => {
        jobManager.abortAllRunning();
        resolve();
      });
    });
  });
}
