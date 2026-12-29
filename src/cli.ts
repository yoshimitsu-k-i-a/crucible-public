#!/usr/bin/env node
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runBlindTrial } from './verification/blind/blind-engine.js';
import { migrateChatSpecs } from './execution/worktree/chat-spec-migration.js';
import { chatReviewInput } from './execution/worktree/chat-review.js';
import {
  buildChatHandoffContext,
  deleteChatSessionMemory,
  searchChatSessionMemory,
  syncChatSessionMemory,
  type ChatMemoryMessageInput,
} from './intelligence/context/chat-memory.js';
import { parseSpecForPlan } from './intelligence/indexing/code-index-spec.js';
import { assertSafeProfileName, assertSafeSlug, CONFIG_FILE_NAME, resolveSpecRelPath, loadConfig, normalizeWinPath, resolveAutoAcceptConfig, resolveForgeConfig, resolveProjectPaths } from './config.js';
import { renderDoctorMarkdown } from './cli/cli-views.js';
import { buildDoctorDiagnostics, type DoctorDiagnosticsSnapshot } from './observability/health/dashboard-health.js';
import { clearEvalCache, formatEvalCacheStatsCli, getEvalCacheStats } from './verification/review/eval-cache.js';
import { queryDashboardObservation } from './observability/monitor/dashboard-observation.js';
import { queryRuntimeMonitor, sampleRuntimeMonitor } from './observability/monitor/runtime-monitor.js';
import { queryProjectHealth } from './observability/health/project-health.js';
import { queryIntervalReports } from './observability/telemetry/interval-report.js';
import { DEFAULT_USD_TO_JPY } from './observability/cost/usage-cost.js';
import { queryExecutionTelemetry, renderExecutionTelemetryMarkdown, type ExecutionTelemetryReport } from './observability/telemetry/execution-telemetry.js';
import { MAX_FORGE_DIGEST_LINES, resolveForgeProgressMode, resolveSurgeonTimeoutMs, runForgeTask } from './execution/forge/forge.js';
import {
  auditKnowledgeStore,
  formatKnowledgeAuditCli,
  formatKnowledgeContextBlock,
  formatKnowledgeListCli,
  formatKnowledgeSearchCli,
  listKnowledgeCards,
  rebuildKnowledgeIndex,
  refreshKnowledgeCardAnchors,
  saveKnowledgeCard,
  searchKnowledgeCards,
  VALID_KNOWLEDGE_KINDS,
  VALID_KNOWLEDGE_STATUSES,
} from './intelligence/knowledge/knowledge-store.js';
import { abortTaskExecution, type terminateWorkerProcessTree } from './governance/protocol/lifecycle.js';
import {
  auditOntologyCatalog,
  formatOntologyAuditSummary,
  formatOntologyListCli,
  getOntologyRelPath,
  loadOntologyCatalog,
  resolveOntologyConfig,
  resolveOntologyForPaths,
  scaffoldOntologyMarkdown,
} from './governance/ontology/ontology-catalog.js';
import { formatScopeInspection, inspectScope, trackedScopeFiles } from './governance/scope/scope-inspection.js';
import { formatScopeUsage, readScopeUsage } from './governance/scope/scope-usage.js';
import {
  approveOrchestratorGate,
  cancelOrchestratorItemWithTermination,
  getOrchestratorSnapshot,
  reconcileStaleOrchestratorSessions,
  retryOrchestratorItem,
  submitOrchestratorRequest,
  type OrchestratorLimits,
} from './orchestration/queue/orchestrator.js';
import { DEFAULT_ORCHESTRATOR_MAX_TICKS, runOrchestratorLoop, type OrchestratorWorkerAdapters } from './orchestration/dispatch/orchestrator-runner.js';
import { ensureOrchestratorIsolationEnv, evaluateOrchestratorPreToolUse } from './orchestration/dispatch/orchestrator-isolation.js';
import { runOrchestratorMcpServer } from './orchestration/dispatch/orchestrator-mcp.js';
import {
  discardChatWorktree,
  ensureChatWorktree,
  getChatWorktreeStatus,
  mergeChatWorktreeToMain,
  syncChatWorktreeFromMain,
} from './execution/worktree/chat-worktree.js';
import {
  discardIntegrationBatch,
  retryPromoteIntegrationBatch,
} from './orchestration/integration/integration-batch.js';
import {
  evaluateIntegrationEligibility,
  getOrchestratorLogicalView,
  issueOrReviseWorkOrder,
  recordHumanDecision,
  recordProductQualityAlert,
  recordProductRuling,
  recordQualityVerdict,
  recordScopeEscalation,
  requestHumanDecision,
} from './governance/protocol/protocol-ledger.js';
import { probeAllBinaries } from './execution/runners/binary-resolver.js';
import { resolveCodexAuthSeedPath } from './execution/runners/codex-runner.js';
import { exportLedgerJsonl, rebuildStateDb, STATE_DB_REL_PATH, withStateDb, type OrchestratorGateMode, type OrchestratorLane } from './infrastructure/database/state-db.js';
import { buildOverviewData, initWorkspace, renderOverviewMarkdown, writeFileAtomic, writeOverviewSnapshot } from './infrastructure/database/state-snapshot.js';
import { listSessionAttachmentsForOrchestrator, registerSessionAttachment } from './intelligence/context/session-attachments.js';
import { inspectSessionAttachments } from './verification/visual/visual-inspector.js';
import { buildWorldSummary } from './observability/health/world-summary.js';
import { computeCostReport, formatDurationCompact, importConversationUsage, readLedgerEntries, refreshRuntimeCostReport, renderCostCliSummary, renderCostReportMarkdown, RUNTIME_COST_REPORT_REL_PATH, syncWorkspaceConversationUsage } from './observability/cost/usage-cost.js';
import { countProductionLines, verifyWorkspace } from './verification/evidence/verifier.js';
import { acceptWorktree, assertChatSessionTaskAccess, CHAT_SESSION_ENV_VAR, claimTaskOwnerIfChatWorkspace, discardWorktree, revertWorktree, RUNTIME_TRIALS_DIR, verifyWorktreeTask } from './execution/worktree/worktree.js';
import type { ActualBilling, BlindConsensusRecord, BlindMode, CrucibleConfig, EvalCacheKind, EvaluatorTrialResult, KnowledgeCardKind, KnowledgeCardStatus, ModelSpecConfig, ProviderKind, TaskComplexity } from './types.js';

export const VALUE_FLAGS = ['--repo', '--assessment', '--base', '--commit', '--mode', '--evaluators', '--reason', '--option', '--max-fixes', '--max-resumes', '--expected-sha', '--slug', '--id', '--feature', '--title', '--status', '--billing', '--role', '--quota-pct', '--daily-budget-jpy', '--usd-jpy', '--tier', '--since-hours', '--since-days', '--days', '--file', '--complexity', '--profile', '--provider', '--model', '--effort', '--files', '--image', '--current', '--target', '--rounds', '--cwd', '--artifact', '--version', '--session', '--max-rounds', '--from-jsonl', '--out', '--port', '--budget-tokens', '--kind', '--applies-to', '--subsystem', '--summary', '--tags', '--tag', '--anchors', '--body', '--body-file', '--limit', '--max-chars', '--request', '--scope', '--depends-on', '--chat-id', '--design-gate', '--merge-gate', '--max-design', '--max-impl', '--spec', '--priority', '--max-ticks', '--stage', '--stale-ms', '--dismiss', '--message', '--tasks', '--purpose', '--success', '--avoid', '--pivot', '--hypothesis', '--expect'] as const;

export interface CliDeps {
  reviewPdmInstruction?: import('./orchestration/triage/pdm-intake.js').PdmIntake;
  maintenanceServices?: Partial<import('./governance/scope/maintenance-session.js').MaintenanceServices>;
  confirmMaintenanceRelease?: (prompt: string) => Promise<string>;
  runBlindTrial?: typeof runBlindTrial;
  runForge?: typeof runForgeTask;
  runOrchestrator?: typeof runOrchestratorLoop;
  orchestratorAdapters?: OrchestratorWorkerAdapters;
  abortTask?: typeof abortTaskExecution;
  terminateWorker?: typeof terminateWorkerProcessTree;
  clearWatchdog?: () => void;
  armWatchdog?: (timeoutMs: number) => void;
  writeOut?: (text: string) => void;
  writeErr?: (text: string) => void;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  isStderrTTY?: boolean;
}

function logFallbackNotices(results: readonly EvaluatorTrialResult[], slugPrefix?: string): void {
  for (const ev of results) {
    if (!ev.fallbackFrom) continue;
    const label = slugPrefix ? `${slugPrefix}/${ev.evaluatorId}` : ev.evaluatorId;
    console.log(`Fallback [${label}]: ${ev.fallbackFrom} quota exhausted -> ran ${ev.provider}/${ev.observedModel ?? ev.model}`);
  }
}

function formatConsensusCliSummary(c?: BlindConsensusRecord): string | null {
  if (!c || c.roundsExecuted <= 0) return null;
  const upheld = c.outcomes.filter((o) => o.blocking).length;
  return `Consensus: status=${c.status} rounds=${c.roundsExecuted}/${c.maxRounds} issues=${c.issues.length} upheld=${upheld}`;
}

function armWatchdog(_timeoutMs: number): void {
  // Wall-clock CLI hard-kill watchdogs are abolished.
}

function readFlag(args: string[], name: string): string | undefined {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === name && args[i + 1] !== undefined) return args[i + 1];
    if (arg.startsWith(`${name}=`)) return arg.slice(name.length + 1);
  }
  return undefined;
}

function readFlagList(args: string[], name: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    let raw: string | undefined;
    if (arg === name && args[i + 1] !== undefined) { raw = args[i + 1]; i += 1; }
    else if (arg.startsWith(`${name}=`)) raw = arg.slice(name.length + 1);
    if (raw) out.push(...raw.split(',').map((s) => s.trim()).filter(Boolean));
  }
  return out;
}

function readRepeatedFlag(args: string[], name: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    let raw: string | undefined;
    if (arg === name && args[i + 1] !== undefined) { raw = args[i + 1]; i += 1; }
    else if (arg.startsWith(`${name}=`)) raw = arg.slice(name.length + 1);
    if (raw?.trim()) out.push(raw.trim());
  }
  return out;
}

const readSlugFlag = (args: string[], name: string, label: string): string | undefined => {
  const raw = readFlag(args, name);
  return raw ? assertSafeSlug(raw, label) : undefined;
};

const reqSlug = (raw: string | undefined, cmd: string): string => {
  const slug = raw ? assertSafeSlug(raw) : '';
  if (!slug) throw new Error(`${cmd} requires <slug>.`);
  return slug;
};

function parseNumFlag(args: string[], name: string, min: number, exclusive: boolean): number | undefined {
  const raw = readFlag(args, name);
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n) || (exclusive ? n <= min : n < min)) throw new Error(`${name} must be a finite number ${exclusive ? '>' : '>='} ${min}.`);
  return n;
}

function readPathFlag(args: string[], name: string): string | undefined {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    let raw: string | undefined;
    if (arg === name) {
      raw = args[i + 1];
      if (raw === undefined || raw.startsWith('--')) throw new Error(`${name} requires a non-empty path.`);
    } else if (arg.startsWith(`${name}=`)) {
      raw = arg.slice(name.length + 1);
    } else {
      continue;
    }
    const trimmed = raw.trim();
    if (!trimmed || raw.includes('\0')) throw new Error(`${name} requires a non-empty path without NUL bytes.`);
    return trimmed;
  }
  return undefined;
}

export function positionalArgs(args: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg.startsWith('--')) { if ((VALUE_FLAGS as readonly string[]).includes(arg) && !arg.includes('=')) i += 1; continue; }
    out.push(arg);
  }
  return out;
}

function parseModeAndEvaluators(rest: string[], _defaultMode: BlindMode): { mode?: BlindMode; explicitMode: boolean; evaluatorIds?: string[]; zeroContext?: boolean } {
  const hasModeFlag = rest.some((a) => a === '--mode' || a.startsWith('--mode='));
  const rawMode = readFlag(rest, '--mode');
  const zeroContext = rest.includes('--zero-context');
  if (hasModeFlag) {
    if (!rawMode || !['blackbox', 'audit', 'both'].includes(rawMode)) throw new Error(`Invalid --mode "${String(rawMode)}".`);
  }
  const evalsRaw = readFlag(rest, '--evaluators');
  const evaluatorIds = evalsRaw ? evalsRaw.split(',').map((s) => s.trim()).filter(Boolean) : undefined;
  const resolved = hasModeFlag
    ? { mode: rawMode as BlindMode, explicitMode: true }
    : zeroContext
      ? { mode: 'both' as BlindMode, explicitMode: true }
      : { explicitMode: false };
  return {
    ...resolved,
    ...(evaluatorIds ? { evaluatorIds } : {}),
    ...(zeroContext ? { zeroContext: true } : {}),
  };
}

function runDoctor(
  repoRoot: string,
  rest: string[] = [],
  writeOut: (text: string) => void = (t) => { process.stdout.write(t); },
  env: NodeJS.ProcessEnv = process.env,
): number {
  const wantJson = rest.includes('--json'), wantMd = rest.includes('--md');
  if (wantJson && wantMd) throw new Error('Cannot combine --json and --md.');
  const config = loadConfig(repoRoot), { files, lines } = countProductionLines(repoRoot, config.loc, config.paths);
  const binaries = probeAllBinaries(env), codexSeed = resolveCodexAuthSeedPath(env), claudeCreds = path.join(os.homedir(), '.claude', '.credentials.json');
  const locExceeded = config.maxProductionLines > 0 && lines > config.maxProductionLines;
  const exitCode = binaries.find((b) => b.provider === 'agy')?.executablePath === null || locExceeded ? 1 : 0;
  let diagnostics: DoctorDiagnosticsSnapshot | null = null;
  try {
    diagnostics = buildDoctorDiagnostics(repoRoot, { config });
  } catch {
    diagnostics = null;
  }
  const auth = { codex: codexSeed ?? null, claude: fs.existsSync(claudeCreds) ? claudeCreds : null };
  if (wantMd) {
    writeOut(renderDoctorMarkdown({ nodeVersion: process.version, repoRoot, config, productionLoc: { lines, files, maxProductionLines: config.maxProductionLines, exceeded: locExceeded }, binaries, auth, diagnostics }));
    return exitCode;
  }
  if (wantJson) {
    const payload: Record<string, unknown> = {
      nodeVersion: process.version,
      repoRoot,
      productionLoc: { lines, files, maxProductionLines: config.maxProductionLines, exceeded: locExceeded },
      surgeon: config.worker,
      models: config.models ?? null,
      binaries,
      auth,
      ...(diagnostics ? {
        harness: diagnostics.harness,
        costSplit: diagnostics.costSplit,
        testProfile: diagnostics.testProfile,
        testQuality: diagnostics.testQuality,
        overallStatus: diagnostics.health.overallStatus,
        topBottleneck: diagnostics.health.ambient.topBottleneck,
        verification: diagnostics.health.verification,
        findings: diagnostics.health.findings,
      } : {}),
    };
    writeOut(`${JSON.stringify(payload, null, 2)}\n`);
    return exitCode;
  }

  writeOut(`Node: ${process.version} | Root: ${repoRoot}\n`);
  writeOut(`${config.maxProductionLines > 0 ? `Production LOC: ${lines}/${config.maxProductionLines} across ${files} files (${locExceeded ? 'EXCEEDED' : 'OK'})` : `Production LOC: ${lines} across ${files} files (cap disabled)`}\n`);
  writeOut(`Surgeon: ${config.worker.provider} (${config.worker.effort === 'default' ? config.worker.model : `${config.worker.model}/${config.worker.effort}`})\n`);
  if (config.models) {
    const fmt = (s: ModelSpecConfig) => `${s.provider !== 'agy' ? `${s.provider}:` : ''}${s.effort === 'default' ? s.model : `${s.model}/${s.effort}`}`;
    const tierKeys = ['simple', 'standard', 'complex'] as const;
    const extraProfiles = Object.keys(config.models.workerProfiles ?? {})
      .filter((k) => !(tierKeys as readonly string[]).includes(k))
      .sort();
    const parts = [
      config.models.quick && `triage=${fmt(config.models.quick)}`,
      config.models.chat && `consultation=${fmt(config.models.chat)}`,
      config.models.ask && `consult=${fmt(config.models.ask)}`,
      config.models.moderator && `moderator=${fmt(config.models.moderator)}`,
      ...tierKeys.map((t) => config.models?.workerProfiles?.[t] && `surgeon.${t}=${fmt(config.models.workerProfiles[t]!)}`),
      ...extraProfiles.map((name) => config.models?.workerProfiles?.[name] && `surgeon.${name}=${fmt(config.models.workerProfiles[name]!)}`),
    ].filter(Boolean);
    if (parts.length > 0) writeOut(`Models: ${parts.join(' | ')}\n`);
  }
  for (const b of binaries) writeOut(`CLI [${b.provider}]: ${b.executablePath ?? 'MISSING'} (${b.source})\n`);
  writeOut(`Auth [codex]: ${codexSeed ?? 'missing'}\n`);
  writeOut(`Auth [claude]: ${fs.existsSync(claudeCreds) ? claudeCreds : 'missing'}\n`);

  if (diagnostics) {
    writeOut(`Harness: active=[${diagnostics.harness.activeLayers.join(', ') || 'none'}] | idle=[${diagnostics.harness.idleLayers.join(', ') || 'none'}]\n`);
    const cs = diagnostics.costSplit;
    if (cs.grossJpy > 0) {
      writeOut(`CostSplit: EXEC ¥${Math.round(cs.execJpy).toLocaleString('en-US')} (${cs.execSharePct.toFixed(1)}%) | CONSULT ¥${Math.round(cs.consultJpy).toLocaleString('en-US')} (${cs.consultSharePct.toFixed(1)}%) | Rework ${diagnostics.health.verification.reworkRatePct.toFixed(1)}%\n`);
    }
    const tb = diagnostics.health.ambient.topBottleneck;
    const topStep = diagnostics.health.verification.steps[0];
    if (tb.source !== 'none') {
      writeOut(`Bottleneck: ${tb.label} (${tb.detail}) [${tb.severity}]\n`);
    } else if (topStep) {
      writeOut(`Bottleneck: none (top step: ${topStep.step} avg ${formatDurationCompact(topStep.avgDurationMs)}, ${topStep.sharePct.toFixed(1)}% of verify)\n`);
    }
    if (diagnostics.testProfile) {
      const tp = diagnostics.testProfile;
      const top3 = tp.topSlowFiles
        .slice(0, 3)
        .map((f) => `${path.posix.basename(f.file.replace(/\\/g, '/'))}:${formatDurationCompact(f.durationMs)}`)
        .join(', ');
      writeOut(`TestProfile (${tp.mode}, wall ${formatDurationCompact(tp.wallDurationMs)}, ${tp.selectedFileCount}/${tp.totalFileCount} files): top=[${top3 || 'none'}]\n`);
    }
    const th = diagnostics.testQuality;
    writeOut(`TestQuality: ${th.testLines}/${th.productionLines} LOC (${th.testToProdRatio.toFixed(2)}x, ${th.testFiles} files) | oversized=${th.oversizedTestFiles.length} | mirrors=${th.totalMirrorFindings} [${th.mode}]\n`);
    const findings = diagnostics.health.findings;
    if (findings.length > 0) {
      writeOut(`Diagnostics (${findings.length}): ${findings.slice(0, 3).map((f) => `[${f.severity}] ${f.title}`).join(' ; ')}\n`);
    }
  }
  return exitCode;
}

const PM_USAGE = '          pm [list|requests] [--json] | pm goal <goalId> --tasks a,b --purpose "..." [--success "..."] [--avoid "..."] [--pivot "..."] | pm plan <workOrderId> --hypothesis "..." --expect "..." | pm correct <decisionId> --reason "..."';

export async function runCli(argv: string[] = process.argv.slice(2), deps: CliDeps = {}): Promise<number> {
  const [command, ...rest] = argv;
  const writeOut = deps.writeOut ?? ((text: string) => { process.stdout.write(text); });
  const writeErr = deps.writeErr ?? ((text: string) => { process.stderr.write(text); });
  const setWatchdog = deps.armWatchdog ?? armWatchdog;
  const env = deps.env ?? process.env;

  try {
    if (!command || command === '--help' || command === '-h' || command === 'help') {
      writeOut(`${[
        'Crucible — Isolated Workers + On-Demand Independent Quality Review',
        'Commands: environment plan|approve|prepare <profile> [digest] | diagnose [--json] [--md]',
        '          reconcile retired [--apply --ids ID,ID] [--repo <path>] [--json] (preview by default)',
        '          reconcile history [--apply --task SLUG --expected-head SHA] [--repo <path>] [--json]',
        '          storage [--json] [--repo <path>] (read-only runtime and Git worktree inventory)',
        '          config migrate [--repo <path>] [--apply] [--json] (preview by default)',
        '          maintenance status | maintenance diagnose (Git inventory without SQLite)',
        '          maintenance release <id> (interactive revocation, preserve all working files)',
        '          verification-plan [--files path1,path2] [--json] (preview configured verification and visual triggers)',
        '          init | overview [--write] [--json] | state rebuild [--from-jsonl <path>] [--force] | verify [<slug>] [--tier fast|full] [--no-write-guard]',
        '          domains sync|plan|check|run [--base <ref>] [--tasks <slug,...>] [--jobs <n>]',
        '          proto state [--session <id>] [--summary|--json]',
        '          chat-wt migrate-specs <sessionId> [--apply] [--json]',
        '          chat-wt review <sessionId> [--base <ref>] [--json]',
        '          run <slug> [--feature <f>] [--complexity simple|standard|complex] [--profile <name>] [--provider agy|codex|claude] [--model <m>] [--effort <e>] [--resume] [--review|--no-review] [--quick] [--mode blackbox|audit|both] [--evaluators id1,id2] [--max-fixes 1] [--max-resumes 2] [--skip-e2e] [--skip-semantic-contracts] [--no-context] [--no-knowledge] [--no-scout] [--no-write-guard] [--no-cache] [--auto-merge|--no-auto-merge] [--verbose|--quiet]',
        '          review <slug> [--feature <f>] [--quick] [--mode blackbox|audit|both] [--evaluators id1,id2] [--zero-context] [--no-cache] | merge <slug> [--allow-simplify] [--reuse-review] [--expected-sha <sha>]',
        '          cancel <slug> --reason "..." [--save-knowledge] | abort <slug> [--reason "..."] [--chat-id <id>] [--json]',
        '          revert <slug> --reason "..." [--commit <sha>] [--save-knowledge] [--no-build]',
        '          cost [--slug <s>] [--feature <f>] [--artifact <a>] [--version <v>] [--quota-pct <n>] [--daily-budget-jpy <n>] [--usd-jpy <n>] [--json] [--write]',
        '          cost import <conversation-id> [--slug <s>] [--feature <f>] [--role chat|plan|worker|run-resume|quick] [--no-children] [--rework] [--billing subscription|api]',
        '          cost sync [--since-hours <n>] [--billing subscription|api] | cost export [--out <path>]',
        '          stats [--slug <s>] [--chat-id <id>] [--since <iso>] [--limit <n>] [--json]',
        '          rules init <id> [--title "..."] [--applies-to "g1,g2"] [--force] | rules list [--json] | rules suggest [domain] [--json] | rules usage [--json] | rules check [--strict] [--json] | rules resolve [--files f1,f2] [--slug <slug>] [--json]',
        '          knowledge add <id> --title "..." [--kind decision|architecture|pitfall|convention|runbook] [--status active|deprecated] [--feature <f>] [--subsystem <s>] [--tags t1,t2] [--anchors f1,f2] (--body "..." | --body-file <path>) [--force] [--json]',
        '          knowledge list [--kind k1,k2] [--feature <f>] [--subsystem <s>] [--tag <t>] [--stale-only] [--include-deprecated] [--json]',
        '          knowledge search [query...] [--files f1,f2] [--anchors f1,f2] [--kind k1,k2] [--feature <f>] [--subsystem <s>] [--tag <t>] [--limit <n>] [--max-chars <n>] [--include-stale] [--include-deprecated] [--prompt] [--json]',
        '          knowledge check [--strict] [--json] | knowledge refresh <id> [--prune-missing] [--json] | knowledge reindex [--json]',
        '          cache [stats] [--json] | cache clear [--kind e2e|review|semantic-contract] [--json]',
        PM_USAGE,
        '          queue health [--days 7|30|90] [--json]',
        '          queue submit --slug <s> --title "..." [--request "..."] [--complexity simple|standard|complex] [--scope "a,b"] [--depends-on "s1,s2"] [--chat-id <id>] [--design-gate auto|manual] [--merge-gate auto|manual] [--skip-design] [--json] | queue status [--all] [--max-design N] [--max-impl N] [--serial] [--json] | queue approve <id-or-slug> [--json] | queue cancel <id-or-slug> [--reason "..."] [--json] | queue run [--once|--process-queue] [--max-design N] [--max-impl N] [--max-ticks N] [--no-merge] [--serial] [--json] | queue retry <id-or-slug> [--stage design|impl|merge] [--json] | queue reconcile [--stale-ms N] [--json]',
      ].join('\n')}\n`);
      return 0;
    }

    const repoRoot = normalizeWinPath(readFlag(rest, '--repo') ?? deps.cwd ?? process.cwd()), pos = positionalArgs(rest);
  if (command === 'reconcile') {
    const { runReconcile } = await import('./cli/retirement.js');
    return await runReconcile(repoRoot, rest, writeOut);
  }
  if (command === 'storage') {
    const { storageInventory, renderStorage } = await import('./cli/storage.js');
    const report = storageInventory(repoRoot);
    writeOut(rest.includes('--json') ? JSON.stringify(report, null, 2) + '\n' : renderStorage(report));
    return 0;
  }
  if (command === 'config') {
    const { migrateConfig } = await import('./cli/config-migration.js');
    return migrateConfig(repoRoot, rest, writeOut);
  }
  if (command === 'domains') {
    const { domains } = await import('./execution/workers/domain-contracts.js');
    const report = await domains(repoRoot, rest[0] ?? '', readFlag(rest, '--base') ?? 'HEAD^',
      readFlag(rest, '--tasks')?.split(',') ?? [], Number(readFlag(rest, '--jobs') ?? 2), env, deps.runForge ?? runForgeTask);
    writeOut(JSON.stringify(report, null, 2) + '\n');
    return report.ok ? 0 : 1;
  }
  if (command === 'maintenance') {
    const key = env['CRUCIBLE_MAINTENANCE_KEY'] ?? '';
    delete env['CRUCIBLE_MAINTENANCE_KEY'];
    if (env[CHAT_SESSION_ENV_VAR] || env['CRUCIBLE_CHAT_ID']) throw Error('通常チャットから保守セッションは操作できません。');
    const { runMaintenance, releaseMaintenance } = await import('./governance/scope/maintenance-session.js');
    const confirmRelease = deps.confirmMaintenanceRelease ?? (async (prompt: string) => {
      if (!process.stdin.isTTY || !process.stderr.isTTY) throw Error('保守権限の終了は対話端末で実行してください。');
      const { createInterface } = await import('node:readline/promises');
      const terminal = createInterface({ input: process.stdin, output: process.stderr });
      try { return await terminal.question(prompt); }
      finally { terminal.close(); }
    });
    const data = rest[0] === 'release'
      ? await releaseMaintenance(repoRoot, rest[1] ?? '', confirmRelease)
      : await runMaintenance(repoRoot, rest[0] ?? '', readFlag(rest, '--input'), key, deps.maintenanceServices);
    writeOut(JSON.stringify(data) + '\n');
    return 0;
  }
  if (command === 'diagnose') return runDoctor(repoRoot, rest, writeOut, env);
  if (command === 'init') {
    const res = initWorkspace(repoRoot);
    console.log(`Initialized Crucible (created: ${res.created.join(', ') || 'none'}; refreshed: ${res.refreshed.join(', ') || 'none'}; preserved: ${res.preserved.join(', ') || 'none'})`);
    return 0;
  }
  if (command === 'state') {
    if (pos[0] === 'rebuild') {
      const paths = resolveProjectPaths(repoRoot);
      const fromJsonl = readPathFlag(rest, '--from-jsonl');
      const force = rest.includes('--force');
      const rebuilt = rebuildStateDb(repoRoot, { usageLedgerRel: paths.usageLedgerRel, ...(fromJsonl ? { usageJsonlPath: fromJsonl } : {}), ...(force ? { force: true } : {}) });
      const entries = withStateDb(repoRoot, (db) => {
        if (fromJsonl) {
          try {
            const st = fs.statSync(path.join(repoRoot, paths.usageLedgerRel));
            if (st.isFile()) db.setMeta('legacy_usage_sig', `${st.mtimeMs}:${st.size}`);
          } catch { /* missing */ }
        }
        return db.listLedgerEntries();
      });
      if (entries.some((e) => e.kind === 'usage')) refreshRuntimeCostReport(repoRoot, entries);
      writeOverviewSnapshot(repoRoot);
      writeOut(`Rebuilt state DB: ${rebuilt.importedStatusCount} active task(s), ${rebuilt.importedLedgerCount} ledger entry(s) -> ${STATE_DB_REL_PATH}\n`);
      return 0;
    }
    throw new Error('state only supports "rebuild" (use "crucible overview" to view workspace overview).');
  }
  if (command === 'overview') {
    if (rest.includes('--write')) writeOverviewSnapshot(repoRoot);
    writeOut(rest.includes('--json') ? `${JSON.stringify(buildOverviewData(repoRoot), null, 2)}\n` : renderOverviewMarkdown(repoRoot));
    return 0;
  }
  if (command === 'verify') {
    const slug = pos[0] ? assertSafeSlug(pos[0]) : undefined;
    if (slug) assertChatSessionTaskAccess({ repoRoot, slug, command: 'verify', env });
    const config = loadConfig(repoRoot);
    const rawTier = readFlag(rest, '--tier');
    if (rawTier !== undefined && rawTier !== 'fast' && rawTier !== 'full') throw new Error(`Invalid --tier "${rawTier}": expected fast or full.`);
    const tier = rawTier as 'fast' | 'full' | undefined;
    const noWriteGuard = rest.includes('--no-write-guard');
    setWatchdog(config.evaluatorTimeoutMs * 2 + 120_000);
    const res = slug
      ? await verifyWorktreeTask({ repoRoot, slug, config, ...(tier ? { tier } : {}), ...(noWriteGuard ? { noWriteGuard: true } : {}) })
      : await verifyWorkspace(repoRoot, config, (tier || noWriteGuard) ? { ...(tier ? { tier } : {}), ...(noWriteGuard ? { disableWriteGuard: true } : {}) } : undefined);
    for (const s of res.steps) console.log(`[${s.passed ? 'PASS' : 'FAIL'}] ${s.step} (${s.durationMs}ms): ${s.detail}`);
    return res.passed ? 0 : 1;
  }
  if (command === 'run') {
    const slug = reqSlug(pos[0], 'run');
    assertChatSessionTaskAccess({ repoRoot, slug, command: 'run', env });
    const feature = readSlugFlag(rest, '--feature', 'feature'), config = loadConfig(repoRoot, env);
    const rawComp = readFlag(rest, '--complexity'), rawModel = readFlag(rest, '--model'), rawEffort = readFlag(rest, '--effort');
    if ((rawComp !== undefined || rest.includes('--complexity')) && rawComp !== 'simple' && rawComp !== 'standard' && rawComp !== 'complex') throw new Error(`Invalid --complexity "${rawComp ?? ''}": expected simple, standard, or complex.`);
    const hasProfileFlag = rest.some((a) => a === '--profile' || a.startsWith('--profile='));
    const rawProfile = readFlag(rest, '--profile');
    if (hasProfileFlag && (!rawProfile?.trim() || rawProfile.startsWith('--'))) throw new Error('--profile requires a non-empty profile name.');
    const profile = rawProfile?.trim() ? assertSafeProfileName(rawProfile.trim(), '--profile') : undefined;
    const hasProviderFlag = rest.some((a) => a === '--provider' || a.startsWith('--provider='));
    const rawProvider = readFlag(rest, '--provider');
    if (hasProviderFlag && rawProvider !== 'agy' && rawProvider !== 'codex' && rawProvider !== 'claude') throw new Error(`Invalid --provider "${rawProvider ?? ''}": expected agy, codex, or claude.`);
    const provider = rawProvider as ProviderKind | undefined;
    if (((rawModel !== undefined || rest.includes('--model')) && !rawModel?.trim()) || ((rawEffort !== undefined || rest.includes('--effort')) && !rawEffort?.trim())) throw new Error(`--${(rawModel !== undefined || rest.includes('--model')) && !rawModel?.trim() ? 'model' : 'effort'} requires a non-empty value.`);
    const complexity = rawComp as TaskComplexity | undefined, model = rawModel?.trim(), effort = rawEffort?.trim();
    const rawFixes = readFlag(rest, '--max-fixes');
    if (rawFixes !== undefined && !/^\d+$/.test(rawFixes)) throw new Error('--max-fixes must be a non-negative integer.');
    if (rest.includes('--max-resumes') && readFlag(rest, '--max-resumes') === undefined) throw new Error('--max-resumes requires a non-negative integer.');
    const rawResumes = readFlag(rest, '--max-resumes');
    if (rawResumes !== undefined && !/^\d+$/.test(rawResumes)) throw new Error('--max-resumes must be a non-negative integer.');
    const maxFixes = rawFixes !== undefined ? Number(rawFixes) : 1, maxResumes = rawResumes !== undefined ? Number(rawResumes) : undefined;
    if (rest.some((a) => a.startsWith('--auto-merge='))) throw new Error('--auto-merge does not take a value.');
    if (rest.some((a) => a.startsWith('--no-auto-merge='))) throw new Error('--no-auto-merge does not take a value.');
    const hasAutoAccept = rest.includes('--auto-merge'), hasNoAutoAccept = rest.includes('--no-auto-merge');
    if (hasAutoAccept && hasNoAutoAccept) throw new Error('Cannot combine --auto-merge and --no-auto-merge.');
    const autoMerge: boolean | undefined = hasAutoAccept ? true : hasNoAutoAccept ? false : undefined;
    if (rest.some((a) => a.startsWith('--review='))) throw new Error('--review does not take a value.');
    if (rest.some((a) => a.startsWith('--no-review='))) throw new Error('--no-review does not take a value.');
    const hasBlind = rest.includes('--review'), hasNoBlind = rest.includes('--no-review');
    if (hasBlind && hasNoBlind) throw new Error('Cannot combine --review and --no-review.');
    const forgeCfg = resolveForgeConfig(config);
    const runBlind = hasBlind ? true : hasNoBlind ? false : forgeCfg.defaultReview;
    const parsedMode = parseModeAndEvaluators(rest, config.defaultReviewMode);
    const hasEvaluatorsFlag = rest.some((a) => a === '--evaluators' || a.startsWith('--evaluators='));
    const evaluatorIds = hasEvaluatorsFlag ? parsedMode.evaluatorIds : forgeCfg.reviewEvaluators;
    const triage = rest.includes('--quick'), resume = rest.includes('--resume'), skipE2e = rest.includes('--skip-e2e'), skipSemanticContracts = rest.includes('--skip-semantic-contracts'), noContextPack = rest.includes('--no-context'), noKnowledge = rest.includes('--no-knowledge'), noScout = rest.includes('--no-scout'), noWriteGuard = rest.includes('--no-write-guard'), noEvalCache = rest.includes('--no-cache');
    const progressMode = resolveForgeProgressMode({ verbose: rest.includes('--verbose'), quiet: rest.includes('--quiet'), env, isStderrTTY: deps.isStderrTTY ?? Boolean(process.stderr.isTTY) });
    const stepTimeoutMs = Math.max(config.evaluatorTimeoutMs, resolveSurgeonTimeoutMs({ config, complexity: complexity ?? 'complex', ...(profile ? { profile } : {}), env }));
    const e2eBudget = config.e2e && config.e2e.enabled !== false && !skipE2e ? (1 + (config.e2e.maxFixes ?? 1)) * 2 : 0;
    const semanticBudget = config.semanticContracts?.enabled !== false && !skipSemanticContracts ? 1 + (config.semanticContracts?.maxFixes ?? maxFixes) : 0;
    const mayAutoAccept = autoMerge === true || (autoMerge === undefined && resolveAutoAcceptConfig(config.autoMerge).enabled);
    const acceptBudgetMs = mayAutoAccept ? Math.max(config.evaluatorTimeoutMs * 3, 900_000) : 0;
    claimTaskOwnerIfChatWorkspace({ repoRoot, slug, env });
    setWatchdog((runBlind ? 4 + maxFixes + e2eBudget + semanticBudget + config.evaluators.length : 3 + maxFixes + e2eBudget + semanticBudget) * stepTimeoutMs + acceptBudgetMs + 300_000);
    const result = await (deps.runForge ?? runForgeTask)({ repoRoot, slug, ...(feature ? { feature } : {}), config, ...(complexity ? { complexity } : {}), ...(profile ? { profile } : {}), ...(provider ? { provider } : {}), ...(model ? { model } : {}), ...(effort ? { effort } : {}), maxFixes, ...(maxResumes !== undefined ? { maxResumes } : {}), ...(resume ? { resume: true } : {}), ...(skipE2e ? { skipE2e: true } : {}), ...(skipSemanticContracts ? { skipSemanticContracts: true } : {}), ...(noContextPack ? { noContextPack: true } : {}), ...(noKnowledge ? { noKnowledge: true } : {}), ...(noScout ? { noScout: true } : {}), ...(noWriteGuard ? { noWriteGuard: true } : {}), ...(noEvalCache ? { noEvalCache: true } : {}), runBlind, ...(triage ? { quick: true } : {}), ...(parsedMode.explicitMode && parsedMode.mode ? { mode: parsedMode.mode } : {}), ...(parsedMode.zeroContext ? { zeroContext: true } : {}), ...(evaluatorIds ? { evaluatorIds } : {}), ...(autoMerge !== undefined ? { autoMerge } : {}), ...(deps.env ? { env: deps.env } : {}), progressMode, onProgress: (line) => { writeErr(`${line}\n`); } });
    writeOut(`${result.digest}\n`);
    return result.canMerge ? 0 : 1;
  }
  if (command === 'review') {
    const slug = reqSlug(pos[0], 'review');
    assertChatSessionTaskAccess({ repoRoot, slug, command: 'review', env });
    const feature = readSlugFlag(rest, '--feature', 'feature'), config = loadConfig(repoRoot);
    const triage = rest.includes('--quick'), noCache = rest.includes('--no-cache');
    const consensusRounds = config.reviewConsensus?.maxRounds ?? 2;
    setWatchdog((2 + config.evaluators.length + consensusRounds) * config.evaluatorTimeoutMs + 300_000);
    const parsedMode = parseModeAndEvaluators(rest, config.defaultReviewMode);
    const trial = await runBlindTrial({ repoRoot, slug, ...(feature ? { feature } : {}), config, ...(triage ? { quick: true } : {}), ...(noCache ? { noCache: true } : {}), ...(parsedMode.explicitMode && parsedMode.mode ? { mode: parsedMode.mode } : {}), ...(parsedMode.evaluatorIds ? { evaluatorIds: parsedMode.evaluatorIds } : {}), ...(parsedMode.zeroContext ? { zeroContext: true } : {}) });
    console.log(`Trial ${trial.slug}: recommendation=${trial.overallRecommendation} canMerge=${trial.canMerge} pending=[${trial.pendingEvaluators.join(',')}]${trial.cacheHit ? ' (cache hit)' : ''}`);
    const cs = formatConsensusCliSummary(trial.consensus);
    if (cs) console.log(cs);
    console.log(`Report: ${RUNTIME_TRIALS_DIR}/${trial.slug}.md`);
    logFallbackNotices(trial.evaluatorResults);
    if (trial.bundleTruncated) console.warn(`WARNING [AUDIT_BUNDLE_TRUNCATED]: Audit bundle exceeded maxBundleBytes${trial.omittedFiles?.length ? ` (omitted ${trial.omittedFiles.length} file(s))` : ''}.`);
    if ((trial.roundCount ?? 1) >= 3 && !trial.canMerge) console.warn(`WARNING [REVIEW_LOOP_CIRCUIT_BREAKER]: Round ${trial.roundCount} without convergence; consider 'crucible cancel ${trial.slug} --reason "..."'.`);
    if (trial.quickOnly) console.log(`Quick review (${trial.evaluatorResults.length} evaluator(s)). Run 'crucible review ${trial.slug}' for full review gate before merge.`);
    return trial.canMerge ? 0 : 1;
  }
  if (command === 'merge') {
    const slug = reqSlug(pos[0], 'merge');
    assertChatSessionTaskAccess({ repoRoot, slug, command: 'merge', env });
    const hasExpectedSha = rest.some((a) => a === '--expected-sha' || a.startsWith('--expected-sha='));
    let expectedSha: string | undefined;
    if (hasExpectedSha) {
      const rawSha = readFlag(rest, '--expected-sha')?.trim().toLowerCase() ?? '';
      if (!/^[0-9a-f]{7,40}$/.test(rawSha)) {
        throw new Error(`Invalid --expected-sha "${rawSha}". Expected a 7-40 character hexadecimal commit SHA.`);
      }
      expectedSha = rawSha;
    }
    const config = loadConfig(repoRoot, env);
    setWatchdog(Math.max(config.evaluatorTimeoutMs * 3 + 300_000, 900_000));
    const res = await acceptWorktree({
      repoRoot,
      slug,
      allowPrune: rest.includes('--allow-simplify'),
      reuseReview: rest.includes('--reuse-review'),
      ...(expectedSha ? { expectedSha } : {}),
      ...(deps.env ? { env: deps.env } : {}),
    });
    console.log(`Merged ${slug} -> ${res.mergedCommitSha}`);
    if (res.pendingEvaluators.length > 0) console.log(`Pending quota-deferred evaluators: ${res.pendingEvaluators.join(', ')}.`);
    return 0;
  }
  if (command === 'abort') {
    const slug = reqSlug(pos[0], 'abort');
    const hasChatIdFlag = rest.some((a) => a === '--chat-id' || a.startsWith('--chat-id='));
    const chatIdFlag = hasChatIdFlag ? readFlag(rest, '--chat-id')?.trim() : undefined;
    if (hasChatIdFlag && !chatIdFlag) throw new Error('--chat-id requires a non-empty value.');
    const callerChatId = chatIdFlag || env['CRUCIBLE_CHAT_ID']?.trim() || env[CHAT_SESSION_ENV_VAR]?.trim();
    const guardEnv = callerChatId ? { ...env, [CHAT_SESSION_ENV_VAR]: callerChatId } : env;
    assertChatSessionTaskAccess({ repoRoot, slug, command: 'abort', env: guardEnv });
    const reason = readFlag(rest, '--reason');
    const wantJson = rest.includes('--json');
    const res = await (deps.abortTask ?? abortTaskExecution)(repoRoot, slug, {
      ...(reason ? { reason } : {}),
      ...(deps.terminateWorker ? { terminateWorker: deps.terminateWorker } : {}),
    });
    if (wantJson) {
      writeOut(`${JSON.stringify(res, null, 2)}\n`);
    } else {
      const phasePart = res.nextPhase ? `${res.previousPhase ?? 'none'} -> ${res.nextPhase}` : 'no task_status';
      const termPart = res.terminations.length > 0
        ? `terminations=[${res.terminations.map((t) => `${t.workerRef ?? 'null'}:${t.outcome}`).join(', ')}]`
        : 'terminations=[]';
      writeOut(`Aborted ${res.slug} (${phasePart}, cancelledSessions=${res.cancelledSessions.length}, ${termPart}, worktree preserved)\n`);
    }
    return 0;
  }
  if (command === 'cancel') {
    const slug = pos[0] ? assertSafeSlug(pos[0]) : '', reason = readFlag(rest, '--reason') ?? '';
    if (!slug || !reason) throw new Error(`${command} requires <slug> and --reason "...".`);
    assertChatSessionTaskAccess({ repoRoot, slug, command: 'cancel', env });
    const saveKnowledge = rest.includes('--save-knowledge') && !rest.includes('--no-save-knowledge');
    const res = await discardWorktree({ repoRoot, slug, reason, saveKnowledge });
    writeOut(`Cancelled ${slug}. Post-mortem saved to ${res.discardReportPath}\n`);
    if (res.knowledgeCardPath) writeOut(`Knowledge card saved to ${res.knowledgeCardPath}\n`);
    return 0;
  }
  if (command === 'revert') {
    const slug = pos[0] ? assertSafeSlug(pos[0]) : '';
    const reason = readFlag(rest, '--reason')?.trim() ?? '';
    if (!slug || !reason) throw new Error('revert requires <slug> and --reason "...".');
    const hasCommit = rest.some((a) => a === '--commit' || a.startsWith('--commit='));
    let commit: string | undefined;
    if (hasCommit) {
      const rawCommit = readFlag(rest, '--commit')?.trim().toLowerCase() ?? '';
      if (!/^[0-9a-f]{7,64}$/.test(rawCommit)) {
        throw new Error(`Invalid --commit "${rawCommit}". Expected a 7-64 character hexadecimal commit SHA.`);
      }
      commit = rawCommit;
    }
    assertChatSessionTaskAccess({ repoRoot, slug, command: 'revert', env });
    const config = loadConfig(repoRoot, env);
    const saveKnowledge = rest.includes('--save-knowledge') && !rest.includes('--no-save-knowledge');
    const runBuild = !rest.includes('--no-build');
    const baseRef = readFlag(rest, '--base')?.trim();
    if (runBuild) setWatchdog(Math.max(config.evaluatorTimeoutMs * 2, 600_000));
    const res = await revertWorktree({
      repoRoot,
      slug,
      reason,
      ...(commit ? { commit } : {}),
      ...(baseRef ? { baseRef } : {}),
      saveKnowledge,
      runBuild,
      ...(deps.env ? { env: deps.env } : {}),
    });
    writeOut(`Reverted ${slug} (${res.revertedCommitSha.slice(0, 7)}) -> ${res.revertCommitSha}\n`);
    writeOut(`Post-mortem saved to ${res.discardReportPath}\n`);
    if (res.knowledgeCardPath) writeOut(`Knowledge card saved to ${res.knowledgeCardPath}\n`);
    if (res.deprecatedKnowledgeCardPath) writeOut(`Deprecated knowledge card ${res.deprecatedKnowledgeCardPath}\n`);
    return 0;
  }
  if (command === 'cost') {
    const config = loadConfig(repoRoot), slug = readSlugFlag(rest, '--slug', 'slug'), feature = readSlugFlag(rest, '--feature', 'feature');
    if (pos[0] === 'export') {
      const outFlag = readPathFlag(rest, '--out');
      const ndjson = exportLedgerJsonl(repoRoot, { usageLedgerRel: resolveProjectPaths(repoRoot, config).usageLedgerRel });
      if (outFlag) {
        const outPath = path.isAbsolute(outFlag) ? normalizeWinPath(outFlag) : path.resolve(repoRoot, outFlag);
        writeFileAtomic(outPath, ndjson);
        writeOut(`Exported ledger -> ${outFlag}\n`);
      } else {
        writeOut(ndjson);
      }
      return 0;
    }
    if (pos[0] === 'sync') {
      const sinceHours = parseNumFlag(rest, '--since-hours', 0, false), billingRaw = readFlag(rest, '--billing');
      if (billingRaw !== undefined && billingRaw !== 'subscription' && billingRaw !== 'api') throw new Error(`Invalid --billing "${billingRaw}": expected subscription or api.`);
      const syncRes = syncWorkspaceConversationUsage({ repoRoot, ...(sinceHours !== undefined ? { sinceHours } : {}), ...(billingRaw ? { billing: billingRaw as ActualBilling } : {}), config });
      console.log(`Synced transcripts: scanned=${syncRes.scanned} imported=${syncRes.importedCount} backfilled=${syncRes.backfilledLifecycleCount} tokens=${syncRes.totalNewTokens} cost=¥${Math.round(syncRes.totalNewCostJpy).toLocaleString('en-US')}`);
      return 0;
    }
    if (pos[0] === 'import') {
      const conversationId = pos[1]?.trim();
      if (!conversationId) throw new Error('cost import requires <conversation-id>.');
      const billingRaw = readFlag(rest, '--billing'), roleRaw = readFlag(rest, '--role');
      if (billingRaw !== undefined && billingRaw !== 'subscription' && billingRaw !== 'api') throw new Error(`Invalid --billing "${billingRaw}": expected subscription or api.`);
      if (roleRaw !== undefined && roleRaw !== 'chat' && roleRaw !== 'plan' && roleRaw !== 'worker' && roleRaw !== 'run-resume' && roleRaw !== 'quick') throw new Error(`Invalid --role "${roleRaw}": expected chat, plan, worker, run-resume, or quick.`);
      const res = importConversationUsage({ repoRoot, conversationId, ...(slug ? { slug } : {}), ...(feature ? { feature } : {}), ...(roleRaw ? { role: roleRaw } : {}), includeChildren: !rest.includes('--no-children'), ...(rest.includes('--rework') ? { rework: true } : {}), ...(billingRaw ? { billing: billingRaw as ActualBilling } : {}), config });
      console.log(res.imported ? `Imported ${res.conversationId} (${res.slug}/${res.feature}): ${res.totalTokens} tokens, ¥${Math.round(res.costJpy).toLocaleString('en-US')}` : `No new steps to import for ${res.conversationId}.`);
      return 0;
    }
    const rawArtifact = readFlag(rest, '--artifact'), rawVersion = readFlag(rest, '--version');
    if (rawArtifact !== undefined && !rawArtifact.trim()) throw new Error('--artifact requires a non-empty value.');
    if (rawVersion !== undefined && !rawVersion.trim()) throw new Error('--version requires a non-empty value.');
    const artifact = rawArtifact?.trim(), version = rawVersion?.trim();
    const quotaPct = parseNumFlag(rest, '--quota-pct', 0, true), dailySubscriptionBudgetJpy = parseNumFlag(rest, '--daily-budget-jpy', 0, false), usdToJpy = parseNumFlag(rest, '--usd-jpy', 0, true);
    const report = computeCostReport(repoRoot, { config, ...(slug ? { slug } : {}), ...(feature ? { feature } : {}), ...(artifact ? { artifact } : {}), ...(version ? { version } : {}), ...(quotaPct !== undefined ? { quotaPct } : {}), ...(dailySubscriptionBudgetJpy !== undefined ? { dailySubscriptionBudgetJpy } : {}), ...(usdToJpy !== undefined ? { usdToJpy } : {}) });
    if (rest.includes('--write') && readLedgerEntries(repoRoot, config).some((e) => e.kind === 'usage')) {
      const md = renderCostReportMarkdown(report);
      withStateDb(repoRoot, (db) => { db.setCache('cost_report_md', md); });
      writeFileAtomic(path.join(repoRoot, RUNTIME_COST_REPORT_REL_PATH), md);
    }
    if (rest.includes('--json')) writeOut(`${JSON.stringify(report, null, 2)}\n`); else writeOut(renderCostCliSummary(report));
    return 0;
  }
  if (command === 'rules') {
    const sub = pos[0];
    const config = loadConfig(repoRoot);
    const paths = resolveProjectPaths(repoRoot, config);
    const hasFlag = (name: string): boolean => rest.some((a) => a === name || a.startsWith(`${name}=`));
    const wantJson = rest.includes('--json');

    if (sub === 'usage') {
      const usage = readScopeUsage(repoRoot);
      writeOut(wantJson ? JSON.stringify(usage, null, 2) + '\n' : formatScopeUsage(usage));
      return 0;
    }
    if (sub === 'suggest') {
      const docs = loadOntologyCatalog({ repoRoot, ...(config.rules ? { config: config.rules } : {}) })
        .filter(d => d.status === 'active' && (!pos[1] || d.id === pos[1]));
      if (pos[1] && !docs.length) { writeErr('Unknown active domain: ' + pos[1] + '\n'); return 1; }
      const files = trackedScopeFiles(repoRoot);
      const reports = docs.map(d => inspectScope(d, files, config.subsystems));
      writeOut(wantJson ? JSON.stringify(reports, null, 2) + '\n' : reports.map(formatScopeInspection).join('\n'));
      return 0;
    }
    if (sub === 'init') {
      const rawId = pos[1];
      if (!rawId) { writeErr('rules init requires <domain-id>.\n'); return 1; }
      let domainId: string;
      let title: string | undefined;
      let appliesTo: string[] = [];
      try {
        domainId = assertSafeSlug(rawId, 'ontology id');
        if (hasFlag('--title')) {
          const rawTitle = readFlag(rest, '--title')?.trim();
          if (!rawTitle) throw new Error('--title requires a non-empty value.');
          title = rawTitle;
        }
        if (hasFlag('--applies-to')) {
          appliesTo = readFlagList(rest, '--applies-to');
          if (appliesTo.length === 0) throw new Error('--applies-to requires at least one glob.');
        }
        const ontologyDir = resolveOntologyConfig(config.rules).dir;
        const relPath = getOntologyRelPath(ontologyDir, domainId);
        const absPath = path.join(repoRoot, relPath);
        const force = rest.includes('--force');
        if (fs.existsSync(absPath) && !force) {
          writeErr(`Ontology already exists: ${relPath}\n`);
          return 1;
        }
        const md = scaffoldOntologyMarkdown({
          id: domainId,
          ...(title !== undefined ? { title } : {}),
          ...(appliesTo.length > 0 ? { appliesTo } : {}),
        });
        fs.mkdirSync(path.dirname(absPath), { recursive: true });
        fs.writeFileSync(absPath, md, { encoding: 'utf8', flag: force ? 'w' : 'wx' });
        writeOut(`Created ${relPath}\n`);
        return 0;
      } catch (err: unknown) {
        writeErr(`${err instanceof Error ? err.message : String(err)}\n`);
        return 1;
      }
    }
    if (sub === 'list') {
      const docs = loadOntologyCatalog({ repoRoot, ...(config.rules ? { config: config.rules } : {}) });
      if (wantJson) {
        const ontologyDir = resolveOntologyConfig(config.rules).dir;
        writeOut(`${JSON.stringify({ ontologyDir, totalDomains: docs.length, documents: docs }, null, 2)}\n`);
      } else {
        writeOut(formatOntologyListCli(docs));
      }
      return 0;
    }
    if (sub === 'check') {
      const result = auditOntologyCatalog({
        repoRoot,
        ...(config.rules ? { config: config.rules } : {}),
        ...(config.e2e?.criteria ? { rubricConfig: config.e2e.criteria } : {}),
        paths: { ...(config.paths ? { paths: config.paths } : {}), ...(config.loc ? { loc: config.loc } : {}) },
      });
      writeOut(wantJson ? `${JSON.stringify(result, null, 2)}\n` : formatOntologyAuditSummary(result));
      const strict = rest.includes('--strict');
      return result.errors.length > 0 || (strict && result.warnings.length > 0) ? 1 : 0;
    }
    if (sub === 'resolve') {
      try {
        const targetPaths = [...readFlagList(rest, '--files')];
        if (hasFlag('--slug')) {
          const slug = readSlugFlag(rest, '--slug', 'slug');
          if (!slug) throw new Error('--slug requires a valid slug.');
          const specRel = resolveSpecRelPath(repoRoot, paths, slug);
          const specAbs = path.join(repoRoot, specRel);
          if (!fs.existsSync(specAbs)) {
            writeErr(`Specification not found: ${specRel}\n`);
            return 1;
          }
          const parsed = parseSpecForPlan(fs.readFileSync(specAbs, 'utf8'), specAbs);
          targetPaths.push(...parsed.allowedFiles, ...parsed.allowedGlobs);
        }
        if (targetPaths.length === 0) {
          writeErr('Usage: crucible rules resolve [--files f1,f2] [--slug <slug>] [--json]\n');
          return 1;
        }
        const resolved = resolveOntologyForPaths({
          repoRoot,
          paths: targetPaths,
          ...(config.rules ? { config: config.rules } : {}),
          ...(config.e2e?.criteria ? { rubricConfig: config.e2e.criteria } : {}),
        });
        if (wantJson) {
          writeOut(`${JSON.stringify({ inputPaths: targetPaths, ...resolved }, null, 2)}\n`);
        } else {
          const domains = resolved.matchedDocuments.map((d) => d.id).join(', ') || '(none)';
          const lines = [
            `Ontology Resolve: domains=[${domains}] | hash=${resolved.ontologyHash || '(none)'}`,
            `Concepts: ${resolved.concepts.length} | Invariants: ${resolved.invariants.length} | Checks: ${resolved.checks.length} | Metrics: ${resolved.metricTargets.length} | Playbook: ${resolved.playbook.length}`,
            ...resolved.invariants.map((i) => `- [${i.blocking ? 'blocking' : 'advisory'}] \`${i.id}\` | ${i.rule}`),
            ...resolved.checks.map((c) => `- [${c.blocking ? 'blocking' : 'advisory'}] \`${c.id}\` | ${c.criterion}`),
          ];
          writeOut(`${lines.join('\n')}\n`);
        }
        return 0;
      } catch (err: unknown) {
        writeErr(`${err instanceof Error ? err.message : String(err)}\n`);
        return 1;
      }
    }
    writeErr('rules requires subcommand: init | list | check | resolve | suggest | usage\n');
    return 1;
  }
  if (command === 'cache') {
    const sub = pos[0] ?? 'stats';
    const config = loadConfig(repoRoot);
    const wantJson = rest.includes('--json');
    if (sub === 'stats') {
      const stats = getEvalCacheStats(repoRoot, config.evalCache);
      writeOut(wantJson ? `${JSON.stringify(stats, null, 2)}\n` : formatEvalCacheStatsCli(stats));
      return 0;
    }
    if (sub === 'clear') {
      let kind: EvalCacheKind | undefined;
      if (rest.some((a) => a === '--kind' || a.startsWith('--kind='))) {
        const rawKind = readFlag(rest, '--kind')?.trim().toLowerCase();
        if (rawKind !== 'e2e' && rawKind !== 'review' && rawKind !== 'semantic-contract') {
          throw new Error(`Invalid --kind "${rawKind ?? ''}": expected e2e, review, or semantic-contract.`);
        }
        kind = rawKind;
      }
      const deleted = clearEvalCache(repoRoot, kind);
      if (wantJson) {
        writeOut(`${JSON.stringify({ deleted, ...(kind ? { kind } : {}) }, null, 2)}\n`);
      } else {
        writeOut(`Cleared ${deleted} evaluation cache entry(s)${kind ? ` (kind=${kind})` : ''}.\n`);
      }
      return 0;
    }
    throw new Error(`Unknown cache subcommand "${sub}": expected stats or clear.`);
  }
  if (command === 'knowledge') {
    const sub = pos[0]?.trim().toLowerCase();
    const wantJson = rest.includes('--json');
    const hasFlag = (name: string): boolean => rest.some((a) => a === name || a.startsWith(`${name}=`));
    const parseKinds = (): KnowledgeCardKind[] => {
      const kinds = readFlagList(rest, '--kind').map((k) => k.toLowerCase());
      for (const k of kinds) {
        if (!(VALID_KNOWLEDGE_KINDS as readonly string[]).includes(k)) {
          throw new Error(`Invalid --kind "${k}": expected one of ${VALID_KNOWLEDGE_KINDS.join(', ')}.`);
        }
      }
      return kinds as KnowledgeCardKind[];
    };
    const parsePosIntFlag = (name: string): number | undefined => {
      if (!hasFlag(name)) return undefined;
      const raw = readFlag(rest, name)?.trim() ?? '';
      if (!/^[1-9]\d*$/.test(raw)) throw new Error(`Invalid ${name} "${raw}": expected a positive integer.`);
      return Number(raw);
    };

    if (sub === 'add' || sub === 'new' || sub === 'upsert') {
      const id = reqSlug(pos[1], `knowledge ${sub}`);
      const title = readFlag(rest, '--title')?.trim() ?? '';
      if (!title) throw new Error(`knowledge ${sub} requires --title "...".`);
      let kind: KnowledgeCardKind = 'decision';
      if (hasFlag('--kind')) {
        const rawKind = readFlag(rest, '--kind')?.trim().toLowerCase() ?? '';
        if (!(VALID_KNOWLEDGE_KINDS as readonly string[]).includes(rawKind)) {
          throw new Error(`Invalid --kind "${rawKind}": expected one of ${VALID_KNOWLEDGE_KINDS.join(', ')}.`);
        }
        kind = rawKind as KnowledgeCardKind;
      }
      let status: KnowledgeCardStatus = 'active';
      if (hasFlag('--status')) {
        const rawStatus = readFlag(rest, '--status')?.trim().toLowerCase() ?? '';
        if (!(VALID_KNOWLEDGE_STATUSES as readonly string[]).includes(rawStatus)) {
          throw new Error(`Invalid --status "${rawStatus}": expected one of ${VALID_KNOWLEDGE_STATUSES.join(', ')}.`);
        }
        status = rawStatus as KnowledgeCardStatus;
      }
      const feature = hasFlag('--feature') ? assertSafeSlug(readFlag(rest, '--feature') ?? '', 'feature') : undefined;
      const subsystem = hasFlag('--subsystem') ? assertSafeSlug(readFlag(rest, '--subsystem') ?? '', 'subsystem') : undefined;
      const tags = [...readFlagList(rest, '--tags'), ...readFlagList(rest, '--tag')];
      const anchors = readFlagList(rest, '--anchors');
      const hasBody = hasFlag('--body'), hasSummary = hasFlag('--summary'), hasBodyFile = hasFlag('--body-file');
      if ((hasBody || hasSummary) && hasBodyFile) throw new Error('Cannot combine --body/--summary with --body-file.');
      if (hasBody && hasSummary) throw new Error('Cannot combine --body and --summary.');
      let body = '';
      if (hasBodyFile) {
        const bodyPath = readPathFlag(rest, '--body-file')!;
        const absBodyPath = path.isAbsolute(bodyPath) ? normalizeWinPath(bodyPath) : path.resolve(repoRoot, bodyPath);
        if (!fs.existsSync(absBodyPath) || !fs.statSync(absBodyPath).isFile()) {
          throw new Error(`Body file not found: ${bodyPath}`);
        }
        body = fs.readFileSync(absBodyPath, 'utf8');
      } else {
        body = readFlag(rest, hasSummary ? '--summary' : '--body') ?? '';
      }
      if (!body.trim()) throw new Error(`knowledge ${sub} requires --body, --summary, or --body-file.`);
      const evalRes = saveKnowledgeCard({
        repoRoot,
        id,
        title,
        kind,
        status,
        ...(feature ? { feature } : {}),
        ...(subsystem ? { subsystem } : {}),
        tags,
        anchors,
        body,
        force: rest.includes('--force'),
      });
      if (wantJson) {
        writeOut(`${JSON.stringify(evalRes, null, 2)}\n`);
      } else {
        writeOut(`Saved knowledge card "${evalRes.card.id}" -> ${evalRes.card.relPath} [${evalRes.freshness}] (${evalRes.card.bodyChars} chars)\n`);
      }
      return 0;
    }

    if (sub === 'list' || sub === 'ls') {
      const kinds = parseKinds();
      const feature = hasFlag('--feature') ? assertSafeSlug(readFlag(rest, '--feature') ?? '', 'feature') : undefined;
      const subsystem = hasFlag('--subsystem') ? assertSafeSlug(readFlag(rest, '--subsystem') ?? '', 'subsystem') : undefined;
      const tags = [...readFlagList(rest, '--tag'), ...readFlagList(rest, '--tags')];
      const cards = listKnowledgeCards({
        repoRoot,
        ...(kinds.length > 0 ? { kinds } : {}),
        ...(feature ? { feature } : {}),
        ...(subsystem ? { subsystem } : {}),
        ...(tags.length > 0 ? { tags } : {}),
        staleOnly: rest.includes('--stale-only'),
        includeDeprecated: rest.includes('--include-deprecated'),
      });
      writeOut(wantJson ? `${JSON.stringify({ total: cards.length, cards }, null, 2)}\n` : formatKnowledgeListCli(cards));
      return 0;
    }

    if (sub === 'search' || sub === 'query' || sub === 'find') {
      const wantPrompt = rest.includes('--prompt');
      if (wantJson && wantPrompt) throw new Error('Cannot combine --json and --prompt.');
      const queryText = pos.slice(1).join(' ').trim();
      const paths = [...readFlagList(rest, '--files'), ...readFlagList(rest, '--anchors')];
      const kinds = parseKinds();
      const feature = hasFlag('--feature') ? assertSafeSlug(readFlag(rest, '--feature') ?? '', 'feature') : undefined;
      const subsystem = hasFlag('--subsystem') ? assertSafeSlug(readFlag(rest, '--subsystem') ?? '', 'subsystem') : undefined;
      const tags = [...readFlagList(rest, '--tag'), ...readFlagList(rest, '--tags')];
      const limit = parsePosIntFlag('--limit');
      const maxChars = parsePosIntFlag('--max-chars');
      const res = searchKnowledgeCards({
        repoRoot,
        ...(queryText ? { query: queryText } : {}),
        ...(paths.length > 0 ? { paths } : {}),
        ...(kinds.length > 0 ? { kinds } : {}),
        ...(feature ? { feature } : {}),
        ...(subsystem ? { subsystem } : {}),
        ...(tags.length > 0 ? { tags } : {}),
        includeStale: rest.includes('--include-stale'),
        includeDeprecated: rest.includes('--include-deprecated'),
        ...(limit !== undefined ? { limit } : {}),
        ...(maxChars !== undefined ? { maxChars } : {}),
      });
      if (wantJson) {
        writeOut(`${JSON.stringify(res, null, 2)}\n`);
      } else if (wantPrompt) {
        const block = formatKnowledgeContextBlock(res.hits, maxChars !== undefined ? { maxChars } : undefined);
        writeOut(block ? (block.endsWith('\n') ? block : `${block}\n`) : '');
      } else {
        writeOut(formatKnowledgeSearchCli(res));
      }
      return 0;
    }

    if (sub === 'check' || sub === 'verify' || sub === 'audit') {
      const res = auditKnowledgeStore({ repoRoot, strict: rest.includes('--strict') });
      writeOut(wantJson ? `${JSON.stringify(res, null, 2)}\n` : formatKnowledgeAuditCli(res));
      return res.passed ? 0 : 1;
    }

    if (sub === 'refresh' || sub === 'reanchor') {
      const id = reqSlug(pos[1], `knowledge ${sub}`);
      const evalRes = refreshKnowledgeCardAnchors({
        repoRoot,
        id,
        pruneMissing: rest.includes('--prune-missing'),
      });
      if (wantJson) {
        writeOut(`${JSON.stringify(evalRes, null, 2)}\n`);
      } else {
        writeOut(`Refreshed "${evalRes.card.id}" -> [${evalRes.freshness}] (${evalRes.card.anchors.length} anchor(s))\n`);
      }
      return 0;
    }

    if (sub === 'reindex') {
      const res = rebuildKnowledgeIndex({ repoRoot });
      if (wantJson) {
        writeOut(`${JSON.stringify(res, null, 2)}\n`);
      } else {
        writeOut(`Rebuilt knowledge index: ${res.totalIndexed} card(s) (fingerprint=${res.fingerprint.slice(0, 12)})\n`);
      }
      return 0;
    }

    throw new Error(`Unknown knowledge subcommand "${pos[0] ?? ''}": expected add | list | search | check | refresh | reindex.`);
  }
  if (command === 'environment') {
    const { environmentPlan, approveEnvironment, ensureEnvironment } = await import('./infrastructure/environment/environment-manager.js');
    const config = loadConfig(repoRoot, env).environment;
    const [action, name, digest] = pos;
    if (action === 'list') {
      writeOut(JSON.stringify(Object.keys(config?.profiles ?? {})) + '\n');
      return 0;
    }
    if (!name) throw new Error('environment plan|approve|prepare <profile> [digest]');
    if (action === 'approve' && digest) approveEnvironment(repoRoot, config, name, digest);
    else if (action === 'prepare') await ensureEnvironment(repoRoot, repoRoot, config, name, 'repo-main', env);
    else if (action !== 'plan') throw new Error('Expected plan, approve <profile> <digest> or prepare');
    writeOut(JSON.stringify(environmentPlan(repoRoot, config, name, env), null, 2) + '\n');
    return 0;
  }
  if (command === 'pm') {
    if (rest.includes('--help') || rest.includes('-h')) {
      writeOut(PM_USAGE.trim() + '\n');
      return 0;
    }
    if (env[CHAT_SESSION_ENV_VAR] || env['CRUCIBLE_CHAT_ID']) {
      throw new Error('Project-wide PM history and human directions require a terminal outside a chat session.');
    }
    const { listPmDecisions, assignPmGoal, recordPmPlan, correctPmDecision } = await import('./orchestration/triage/product-ledger.js');
    const [sub = 'list', id] = pos;
    const json = rest.includes('--json');
    const print = (data: unknown, message: string): void => writeOut((json ? JSON.stringify(data, null, 2) : message) + '\n');
    if (sub === 'requests' && pos.length === 1) {
      const { extractPendingHumanDecisionsFromDb } = await import('./orchestration/queue/orchestrator.js');
      const requests = withStateDb(repoRoot, db => extractPendingHumanDecisionsFromDb(db,
        db.listOrchestratorItems({ includeTerminal: true })));
      print(requests, requests.map(r => r.id + '  ' + r.summary).join('\n') || 'No pending PdM requests.');
      return 0;
    }
    if (sub === 'list' && pos.length <= 1) {
      const decisions = listPmDecisions(repoRoot);
      print(decisions, decisions.map(d => [
        `${d.createdAt}  [${d.action}]  ${d.id} (${d.source})`,
        `  Goal ${d.goalId} (${d.workOrderId}, ${d.triggerId})  ${d.purpose}`,
        `  Reason: ${d.reason}`,
        `  Evidence: ${d.evidenceIds.join(', ')}`,
        `  Direction: ${d.instruction}`,
        ...(d.correction ? [`  Human correction: ${d.correction}`] : []),
      ].join('\n')).join('\n\n') || 'No PM decisions recorded.');
      return 0;
    }
    if (!id || pos.length !== 2) throw new Error(PM_USAGE.trim());
    const required = (flag: string): string => {
      const value = readFlag(rest, flag)?.trim();
      if (!value || value.startsWith('--')) throw new Error(`pm ${sub} requires ${flag}.`);
      return value;
    };
    if (sub === 'goal') {
      const tasks = required('--tasks').split(',').map(t => t.trim());
      if (tasks.some(t => !t)) throw new Error('pm goal requires nonempty task IDs in --tasks.');
      const purpose = required('--purpose');
      const criteria: Partial<Record<'success' | 'avoid' | 'pivot', string>> = {};
      for (const key of ['success', 'avoid', 'pivot'] as const) {
        const flag = '--' + key;
        if (rest.some(arg => arg === flag || arg.startsWith(flag + '='))) criteria[key] = required(flag);
      }
      assignPmGoal(repoRoot, id, tasks, purpose, criteria);
      print({ goalId: id, tasks, purpose, ...criteria }, `Assigned goal ${id} to ${tasks.join(', ')}.`);
      return 0;
    }
    if (sub === 'plan') {
      const hypothesis = required('--hypothesis');
      const expected = required('--expect');
      recordPmPlan(repoRoot, id, hypothesis, expected);
      print({ workOrderId: id, hypothesis, expected }, `Recorded hypothesis and expected outcome for ${id}.`);
      return 0;
    }
    if (sub === 'correct') {
      const correction = required('--reason');
      correctPmDecision(repoRoot, id, correction);
      print({ id, correction }, `Recorded human correction for ${id}.`);
      return 0;
    }
    throw new Error(PM_USAGE.trim());
  }
  if (command === 'queue') {
    const sub = pos[0]?.trim().toLowerCase();
    if (sub === 'health' || sub === 'health-record') {
      const days = Number(readFlag(rest, '--days') ?? 30);
      const rate = loadConfig(repoRoot, env).cost?.usdToJpy ?? DEFAULT_USD_TO_JPY;
      const assessment = sub === 'health-record' ? readFlag(rest, '--assessment') ?? '' : undefined;
      writeOut(JSON.stringify(queryProjectHealth(repoRoot, days, rate, assessment)) + '\n');
      return 0;
    }
    if (sub === 'report') {
      const until = Math.floor(Date.now()/3600000)*3600000;
      const ranges = [{ from: Number(readFlag(rest, '--from-ms') ?? until-3600000), until: Number(readFlag(rest, '--until-ms') ?? until) }];
      const other = readFlag(rest, '--compare-from-ms');
      if (other !== undefined) ranges.push({ from: Number(other), until: Number(readFlag(rest, '--compare-until-ms')) });
      const rate = loadConfig(repoRoot, env).cost?.usdToJpy ?? DEFAULT_USD_TO_JPY;
      writeOut(JSON.stringify(queryIntervalReports(repoRoot, ranges, readSlugFlag(rest, '--slug', 'slug'), rate)) + '\n');
      return 0;
    }
    if (sub === 'monitor-sample') {
      writeOut(JSON.stringify(await sampleRuntimeMonitor(repoRoot)) + '\n');
      return 0;
    }
    if (sub === 'monitor') {
      writeOut(JSON.stringify(await queryRuntimeMonitor(repoRoot, loadConfig(repoRoot, env))) + '\n');
      return 0;
    }
    if (sub === 'dashboard') {
      const untilMs = Date.now();
      const rate = loadConfig(repoRoot, env).cost?.usdToJpy ?? DEFAULT_USD_TO_JPY;
      const chats = readFlag(rest, '--dashboard-chats');
      const report = queryDashboardObservation(repoRoot, { fromMs: untilMs - 86_400_000, untilMs,
        ...(chats ? { chatIds: chats === '-' ? [] : chats.split(',') } : {}) });
      writeOut(JSON.stringify({ ...report, usdToJpy: rate > 0 ? rate : null }) + '\n');
      return 0;
    }
    const wantJson = rest.includes('--json');
    const parseGate = (flag: string): OrchestratorGateMode | undefined => {
      const raw = readFlag(rest, flag);
      if (raw === undefined) return undefined;
      if (raw !== 'auto' && raw !== 'manual') throw new Error(`Invalid ${flag} "${raw}": expected auto or manual.`);
      return raw;
    };
    const parseNonNegInt = (flag: string): number | undefined => {
      const raw = readFlag(rest, flag);
      if (raw === undefined) return undefined;
      if (raw.trim().toLowerCase() === 'unlimited') return Number.POSITIVE_INFINITY;
      if (!/^\d+$/.test(raw)) throw new Error(`${flag} must be a non-negative integer or "unlimited".`);
      return Number(raw);
    };
    const parseLimits = (): OrchestratorLimits | undefined => {
      const maxConcurrentDesign = parseNonNegInt('--max-design');
      const maxConcurrentImpl = parseNonNegInt('--max-impl');
      const maxConcurrentReview = parseNonNegInt('--max-review');
      const serial = rest.includes('--serial');
      return (maxConcurrentDesign !== undefined || maxConcurrentImpl !== undefined || maxConcurrentReview !== undefined || serial)
        ? {
            ...(maxConcurrentDesign !== undefined ? { maxConcurrentDesign } : {}),
            ...(maxConcurrentImpl !== undefined ? { maxConcurrentImpl } : {}),
            ...(maxConcurrentReview !== undefined ? { maxConcurrentReview } : {}),
            ...(serial ? { serial: true } : {}),
          }
        : undefined;
    };

    if (sub === 'submit') {
      const slug = readSlugFlag(rest, '--slug', 'slug');
      if (!slug) throw new Error('queue submit requires --slug <slug>.');
      const title = readFlag(rest, '--title')?.trim() ?? '';
      if (!title) throw new Error('queue submit requires --title "<title>".');
      const requestText = readFlag(rest, '--request');
      const rawComp = readFlag(rest, '--complexity');
      if (rawComp !== undefined && rawComp !== 'simple' && rawComp !== 'standard' && rawComp !== 'complex') {
        throw new Error(`Invalid --complexity "${rawComp}": expected simple, standard, or complex.`);
      }
      const scopeGlobs = readFlagList(rest, '--scope').flatMap((entry) => {
        if (!/\s/.test(entry)) return [entry];
        const parts = entry.split(/\s+/).filter(Boolean);
        return parts.length > 1 && parts.every((part) => /[/.*]/.test(part)) ? parts : [entry];
      });
      const dependsOn = readFlagList(rest, '--depends-on')
        .flatMap((entry) => entry.split(/[,\s]+/).map((s) => s.trim()).filter(Boolean));
      const sourceChatId = readFlag(rest, '--chat-id');
      const workerProfile = readFlag(rest, '--worker-profile')?.trim() || undefined;
      const designApproval = parseGate('--design-gate');
      const mergeApproval = parseGate('--merge-gate');
      const skipDesign = rest.includes('--skip-design');
      const specPath = readFlag(rest, '--spec') ?? (skipDesign ? resolveSpecRelPath(repoRoot, resolveProjectPaths(repoRoot), slug) : undefined);
      const rawPrio = readFlag(rest, '--priority');
      if (rawPrio !== undefined && !/^-?\d+$/.test(rawPrio)) throw new Error('--priority must be an integer.');
      const priority = rawPrio !== undefined ? Number(rawPrio) : undefined;
      const gatePolicy = (designApproval || mergeApproval)
        ? { ...(designApproval ? { designApproval } : {}), ...(mergeApproval ? { mergeApproval } : {}) }
        : undefined;
      const { reviewPdmInstruction } = await import('./orchestration/triage/pdm-intake.js');
      await reviewPdmInstruction(repoRoot, env, 'submit', { title, requestText, gatePolicy, skipDesign, dependsOn }, deps.reviewPdmInstruction);
      const item = submitOrchestratorRequest(repoRoot, {
        slug,
        title,
        ...(requestText !== undefined ? { requestText } : {}),
        ...(rawComp ? { complexity: rawComp as TaskComplexity } : {}),
        scopeGlobs,
        dependsOn,
        ...(sourceChatId !== undefined ? { sourceChatId } : {}),
        ...(workerProfile ? { workerProfile } : {}),
        ...(gatePolicy ? { gatePolicy } : {}),
        ...(skipDesign ? { skipDesign: true } : {}),
        ...(specPath !== undefined ? { specPath } : {}),
        ...(priority !== undefined ? { priority } : {}),
      });
      if (wantJson) {
        writeOut(`${JSON.stringify(item, null, 2)}\n`);
      } else {
        writeOut(`Submitted ${item.id} (${item.slug}) stage=${item.stage} complexity=${item.complexity} gates=${item.gatePolicy.designApproval}/${item.gatePolicy.mergeApproval}\n`);
      }
      return 0;
    }

    if (sub === 'status') {
      const limits = parseLimits();
      const chatId = readFlag(rest, '--chat-id')?.trim() || undefined;
      const snap = getOrchestratorSnapshot(repoRoot, { includeTerminal: rest.includes('--all'), ...(wantJson ? { mergedSince: Date.now() - 86_400_000 } : {}), ...(limits ? { limits } : {}) });
      if (wantJson) {
        let telemetry: ExecutionTelemetryReport | undefined;
        try {
          telemetry = queryExecutionTelemetry(repoRoot, {
            ...(chatId ? { chatSessionId: chatId } : {}),
            includeSidebar: true,
            limitTasks: 8,
          });
        } catch {
          telemetry = undefined;
        }
        writeOut(`${JSON.stringify(telemetry ? { ...snap, telemetry } : snap, null, 2)}\n`);
      } else {
        const lines: string[] = [
          `Orchestrator Status: items=${snap.items.length} activeSessions(design=${snap.plan.activeCounts.design}, impl=${snap.plan.activeCounts.impl}${(snap.plan.activeCounts.review ?? 0) > 0 ? `, review=${snap.plan.activeCounts.review}` : ''}, merge=${snap.plan.activeCounts.merge})`,
        ];
        if (snap.items.length > 0) {
          lines.push('Items:');
          for (const i of snap.items) {
            lines.push(`  - ${i.id} | ${i.slug} | ${i.stage} | prio=${i.priority} | scope=[${i.scopeGlobs.join(',')}]${i.dependsOn.length ? ` | deps=[${i.dependsOn.join(',')}]` : ''}`);
          }
        }
        if (snap.plan.launchable.length > 0) {
          lines.push(`Launchable (${snap.plan.launchable.length}): ${snap.plan.launchable.map((d) => `${d.lane}:${d.slug}`).join(', ')}`);
        }
        if (snap.plan.deferred.length > 0) {
          lines.push(`Deferred (${snap.plan.deferred.length}): ${snap.plan.deferred.map((d) => `${d.lane}:${d.slug}(${d.reason})`).join(', ')}`);
        }
        writeOut(`${lines.join('\n')}\n`);
      }
      return 0;
    }

    if (sub === 'approve') {
      const target = pos[1]?.trim();
      if (!target) throw new Error('orchestrate approve requires <id-or-slug>.');
      const item = approveOrchestratorGate(repoRoot, target);
      if (wantJson) {
        writeOut(`${JSON.stringify(item, null, 2)}\n`);
      } else {
        writeOut(`Approved ${item.id} (${item.slug}) -> ${item.stage}\n`);
      }
      return 0;
    }

    if (sub === 'cancel') {
      const target = pos[1]?.trim();
      if (!target) throw new Error('orchestrate cancel requires <id-or-slug>.');
      const reason = readFlag(rest, '--reason');
      const res = await cancelOrchestratorItemWithTermination(
        repoRoot,
        target,
        reason,
        deps.terminateWorker ? { terminateWorker: deps.terminateWorker } : undefined,
      );
      if (wantJson) {
        writeOut(`${JSON.stringify(res, null, 2)}\n`);
      } else {
        const termSuffix = res.terminations.length > 0
          ? `, terminations=[${res.terminations.map((t) => `${t.workerRef ?? 'null'}:${t.outcome}`).join(', ')}]`
          : '';
        writeOut(`Cancelled ${res.item.id} (${res.item.slug}) -> ${res.item.stage} (cancelledSessions=${res.cancelledSessions.length}${termSuffix})\n`);
      }
      return 0;
    }

    if (sub === 'run') {
      const hasOnce = rest.includes('--once');
      const hasDrain = rest.includes('--process-queue');
      if (hasOnce && hasDrain) throw new Error('Cannot specify both --once and --process-queue.');
      const mode = hasDrain ? 'drain' : 'once';
      const limits = parseLimits();
      const maxTicks = parseNonNegInt('--max-ticks');
      if (maxTicks !== undefined && maxTicks < 1) throw new Error('--max-ticks must be an integer >= 1.');
      const skipMerge = rest.includes('--no-merge');
      const config = loadConfig(repoRoot, env);
      const stepTimeoutMs = Math.max(config.evaluatorTimeoutMs, resolveSurgeonTimeoutMs({ config, complexity: 'complex', env }));
      const e2eBudget = config.e2e && config.e2e.enabled !== false ? (1 + (config.e2e.maxFixes ?? 1)) * 2 : 0;
      const perTickBudgetMs = (3 + 1 + e2eBudget) * stepTimeoutMs + Math.max(config.evaluatorTimeoutMs * 3, 900_000) + 300_000;
      const budgetMs = mode === 'drain' ? perTickBudgetMs * (maxTicks ?? DEFAULT_ORCHESTRATOR_MAX_TICKS) : perTickBudgetMs;
      setWatchdog(Math.min(budgetMs, 2_147_483_647));
      const autoTriage = rest.includes('--no-auto-triage')
        ? false
        : (!deps.orchestratorAdapters || rest.includes('--auto-triage'));
      const res = await (deps.runOrchestrator ?? runOrchestratorLoop)(repoRoot, {
        mode,
        ...(maxTicks !== undefined ? { maxTicks } : {}),
        ...(limits ? { limits } : {}),
        ...(skipMerge ? { skipMerge: true } : {}),
        ...(autoTriage ? { autoTriage: true } : {}),
        ...(deps.orchestratorAdapters ? { adapters: deps.orchestratorAdapters } : {}),
      });
      if (wantJson) {
        writeOut(`${JSON.stringify(res, null, 2)}\n`);
      } else {
        const lines: string[] = [
          `Orchestrator Run (${res.mode}): ticks=${res.ticksExecuted} completed=${res.completed.length} failed=${res.failed.length}${res.stoppedByLimit ? ' (stopped by max-ticks limit)' : ''}`,
        ];
        for (const r of res.completed) lines.push(`  [OK]   ${r.lane} | ${r.item.slug} -> ${r.item.stage}`);
        for (const r of res.failed) lines.push(`  [FAIL] ${r.lane} | ${r.item.slug} -> ${r.item.stage}${r.error ? `: ${r.error}` : ''}`);
        writeOut(`${lines.join('\n')}\n`);
      }
      return res.failed.length === 0 ? 0 : 1;
    }

    if (sub === 'retry') {
      const target = pos[1]?.trim();
      if (!target) throw new Error('orchestrate retry requires <id-or-slug>.');
      const rawStage = readFlag(rest, '--stage');
      if (rawStage !== undefined && rawStage !== 'design' && rawStage !== 'impl' && rawStage !== 'merge') {
        throw new Error(`Invalid --stage "${rawStage}": expected design, impl, or merge.`);
      }
      const item = retryOrchestratorItem(repoRoot, target, rawStage ? { stage: rawStage as OrchestratorLane } : undefined);
      if (wantJson) {
        writeOut(`${JSON.stringify(item, null, 2)}\n`);
      } else {
        writeOut(`Retried ${item.id} (${item.slug}) -> ${item.stage}\n`);
      }
      return 0;
    }

    if (sub === 'reconcile') {
      const staleAfterMs = parseNonNegInt('--stale-ms');
      const deadOnly = rest.includes('--dead-only');
      const autoRetry = rest.includes('--auto-retry');
      const maxAutoRetry = parseNonNegInt('--max-auto-retry');
      const res = reconcileStaleOrchestratorSessions(repoRoot, {
        ...(staleAfterMs !== undefined ? { staleAfterMs } : {}),
        ...(deadOnly ? { deadOnly: true } : {}),
        ...(autoRetry ? { autoRetryDeadWorkers: true } : {}),
        ...(maxAutoRetry !== undefined ? { maxAutoRetryDead: maxAutoRetry } : {}),
      });
      if (wantJson) {
        writeOut(`${JSON.stringify(res, null, 2)}\n`);
      } else {
        const lines: string[] = [
          `Reconciled ${res.reconciled.length} stale orchestrator session(s), ${res.reconciledSpans.length} orphan span(s), auto-retried ${res.autoRetried.length} item(s).`,
        ];
        for (const entry of res.reconciled) {
          lines.push(`  - ${entry.session.id} | ${entry.session.lane} | ${entry.item.slug} -> ${entry.item.stage}`);
        }
        for (const span of res.reconciledSpans) {
          lines.push(`  - span ${span.spanId} | ${span.workOrderId} | ${span.stage} -> ${span.status}`);
        }
        writeOut(`${lines.join('\n')}\n`);
      }
      return 0;
    }

    throw new Error(`Unknown queue subcommand "${pos[0] ?? ''}": expected submit | status | dashboard | monitor | report | health | health-record | approve | cancel | run | retry | reconcile.`);
  }
  const researchMode = rest.includes('--external-only') ? 'external' as const
    : rest.includes('--mixed-research') ? 'mixed' as const : undefined;
  if (command === 'coord-init') {
    const cliEntry = fileURLToPath(import.meta.url);
    const initSessionId = readFlag(rest, '--session')?.trim() || env[CHAT_SESSION_ENV_VAR]?.trim() || undefined;
    const res = ensureOrchestratorIsolationEnv({
      repoRoot,
      cliPath: cliEntry,
      ...(researchMode ? { researchMode } : {}),
      ...(initSessionId ? { sessionId: initSessionId } : {}),
    });
    writeOut(rest.includes('--json')
      ? `${JSON.stringify(res, null, 2)}\n`
      : `Orchestrator isolation ready: ${res.isolationDir}\n`);
    return 0;
  }
  if (command === 'coord-guard') {
    try {
      const raw = fs.readFileSync(0, 'utf8');
      const decision = evaluateOrchestratorPreToolUse(raw, researchMode);
      writeOut(`${JSON.stringify(decision)}\n`);
    } catch {
      writeOut(`${JSON.stringify({ decision: 'deny', reason: 'Failed to evaluate PreToolUse payload (fail-closed).' })}\n`);
    }
    return 0;
  }
  // The extension can terminate an MCP process before its finally block runs.
  // Bound cleanup to the interrupted turn, even if another turn has since started.
  if (command === 'coord-interrupt') {
    const chatSessionId = assertSafeSlug(readFlag(rest, '--session') ?? '', 'session');
    const owner = env[CHAT_SESSION_ENV_VAR]?.trim();
    if (owner && owner !== chatSessionId) throw new Error('Cross-session interrupt denied.');
    const start = Number(readFlag(rest, '--started-ms'));
    const end = Number(readFlag(rest, '--ended-ms'));
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start <= 0 || end < start || end > Date.now()) {
      throw new Error('Invalid interruption interval.');
    }
    const sinceIso = new Date(start).toISOString(), endedAt = new Date(end).toISOString();
    const count = fs.existsSync(path.join(repoRoot, STATE_DB_REL_PATH)) ? withStateDb(repoRoot, db => db.runInTransaction(() => {
      const spans = db.listExecutionSpans({ chatSessionId, stage: 'coord_inspect', status: 'RUNNING', sinceIso });
      let halted = 0;
      for (const span of spans) {
        if (span.startedAt > endedAt) continue;
        db.finishExecutionSpan(span.spanId, { status: 'HALTED', endedAt, detailSummary: 'Chat interrupted' });
        halted++;
      }
      return halted;
    })) : 0;
    writeOut(JSON.stringify({ halted: count }) + '\n');
    return 0;
  }
  if (command === 'coord-mcp') {
    const mcpSessionId = readFlag(rest, '--session')?.trim() || env[CHAT_SESSION_ENV_VAR]?.trim() || undefined;
    await runOrchestratorMcpServer(repoRoot, {
      ...(researchMode ? { researchMode } : {}),
      ...(mcpSessionId ? { sessionId: mcpSessionId } : {}),
      env,
    });
    return 0;
  }
  if (command === 'restore-gate') {
    const { restoreGate } = await import('./execution/worktree/restore-gate.js');
    const data = restoreGate(repoRoot, rest[0] ?? '', readFlag(rest, '--session') ?? '',
      readFlag(rest, '--digest'), readFlag(rest, '--snapshot'), readFlag(rest, '--claim'));
    writeOut(JSON.stringify(data) + '\n');
    return 0;
  }
  if (command === 'scope-change') {
    const { scopeChangeAction } = await import('./governance/scope/scope-change.js');
    const data = await scopeChangeAction(repoRoot, readFlag(rest, '--session') ?? '', rest[0] ?? '',
      readFlag(rest, '--id'), readFlag(rest, '--digest'));
    writeOut(JSON.stringify(data) + '\n');
    return 0;
  }
  if (command === 'quality-change') {
    const { qualityChangeAction } = await import('./governance/ontology/quality-change.js');
    const data = qualityChangeAction(repoRoot, readFlag(rest, '--session') ?? '', rest[0] ?? '',
      readFlag(rest, '--id'), readFlag(rest, '--digest'), readFlag(rest, '--claim'));
    writeOut(JSON.stringify(data) + '\n');
    return 0;
  }
  if (command === 'verification-plan') {
    const { verificationPlan } = await import('./verification/evidence/verification-plan.js');
    const { checkedMaintenancePath } = await import('./governance/scope/maintenance-git.js');
    const files: string[] = [];
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i]!;
      if (arg === '--json' || (arg.startsWith('--repo=') && arg.slice(7).trim())) continue;
      if (arg === '--repo' && rest[i + 1]?.trim() && !rest[i + 1]!.startsWith('--')) { i++; continue; }
      const raw = arg === '--files' ? rest[++i] : arg.startsWith('--files=') ? arg.slice(8) : undefined;
      if (!raw || raw.startsWith('--')) throw Error('Usage: crucible verification-plan [--files path1,path2] [--json]');
      files.push(...raw.split(','));
    }
    checkedMaintenancePath(repoRoot, CONFIG_FILE_NAME);
    const config = loadConfig(repoRoot, env);
    writeOut(JSON.stringify(verificationPlan(config, config, files)) + '\n');
    return 0;
  }
  if (command === 'chat-wt') {
    const pos = positionalArgs(rest);
    const sub = pos[0]?.toLowerCase() ?? '';
    const sessionId = pos[1]?.trim() ?? '';
    if (!sub || !sessionId) {
      throw new Error('Usage: crucible chat-wt <init|status|sync|migrate-specs|review|merge|discard> <sessionId> [--repo <path>] [--base <ref>] [--message <msg>] [--json]');
    }
    const wantJson = rest.includes('--json');
    const baseRef = readFlag(rest, '--base');
    const message = readFlag(rest, '--message');
    const print = (data: unknown, text: string): void => {
      writeOut(wantJson ? `${JSON.stringify(data, null, 2)}\n` : `${text}\n`);
    };
    if (sub === 'init') {
      const res = await ensureChatWorktree({ repoRoot, sessionId, ...(baseRef ? { baseRef } : {}) });
      print(res, `Chat worktree ${res.created ? 'created' : 'ready'}: ${res.slug} (${res.worktreePath})`);
      return 0;
    }
    if (sub === 'migrate-specs') {
      if (baseRef) throw new Error('Migration uses the default merge base only.');
      const result = await migrateChatSpecs(repoRoot, sessionId, env, rest.includes('--apply'));
      print(result, [result.commit ? 'Committed ' + result.commit : 'Preview (use --apply to commit eligible removals)',
        ...result.files, ...result.skipped.map(f => 'Skipped: ' + f)].join('\n'));
      return 0;
    }
    if (sub === 'review') {
      const input = await chatReviewInput(repoRoot, sessionId, env, baseRef);
      if (!baseRef && !wantJson && fs.existsSync(path.join(repoRoot, STATE_DB_REL_PATH))) {
        const preview = await migrateChatSpecs(repoRoot, sessionId, env);
        if (preview.files.length) writeErr(`Found ${preview.files.length} legacy WorkOrder specs. Preview: crucible chat-wt migrate-specs ${sessionId}\n`);
      }
      const trial = await (deps.runBlindTrial ?? runBlindTrial)(input);
      const { slug, candidateCommitSha, overallRecommendation, canMerge, visualEvaluationStatus, visualEvaluationReason } = trial;
      const report = `${RUNTIME_TRIALS_DIR}/${slug}.md`;
      const evidence = trial.visualReview ? 'candidate' : visualEvaluationStatus === 'unavailable'
        ? 'unavailable' : trial.visualAttachmentIds?.length ? 'references' : 'none';
      const comparisons = trial.evaluatorResults.flatMap(r => (r.audit?.visualComparisons ?? []).map(c =>
        ({ evaluatorId: r.evaluatorId, output: trial.visualReview?.pairs[c.view - 1]?.output, ...c })));
      print({ slug, candidateCommitSha, overallRecommendation, canMerge, visualEvaluationStatus, visualEvaluationReason,
        gateFailure: trial.chatGateFailure, evidence, presetId: trial.visualReview?.presetId, artifactDir: trial.visualReview?.artifactDir, comparisons, report },
        [`Product review ${slug} (${candidateCommitSha.slice(0, 7)}) — ${overallRecommendation} canMerge=${canMerge} images=${evidence}`,
          trial.chatGateFailure, trial.chatGateFailure?.includes('other-task-spec') ? 'Preview: crucible chat-wt migrate-specs ' + sessionId : '',
          visualEvaluationReason, report].filter(Boolean).join('\n'));
      return canMerge ? 0 : 1;
    }
    if (sub === 'status') {
      const res = await getChatWorktreeStatus({ repoRoot, sessionId, ...(baseRef ? { baseRef } : {}) });
      print(res, `Chat worktree ${res.slug}: exists=${res.exists} dirty=${res.dirtyCount} ahead=${res.aheadCount} behindMain=${res.behindMainCount}`);
      return 0;
    }
    if (sub === 'sync') {
      const expectedCleanHead = readFlag(rest, '--expected-sha') ?? (rest.includes('--expected-sha') ? '' : undefined);
      const res = await syncChatWorktreeFromMain({ repoRoot, sessionId, cleanOnly: rest.includes('--clean-only'),
        ...(expectedCleanHead !== undefined ? { expectedCleanHead } : {}), ...(baseRef ? { baseRef } : {}) });
      print(res, res.ok
        ? (res.alreadyUpToDate ? `Chat worktree ${res.status.slug} is already up to date with ${res.status.baseRef}.` : `Synced ${res.status.slug} from ${res.status.baseRef}.`)
        : `Sync failed for ${res.status.slug}: ${res.error ?? 'conflict'}`);
      return 0;
    }
    if (sub === 'merge') {
      const res = await mergeChatWorktreeToMain({
        repoRoot,
        sessionId,
        ...(baseRef ? { baseRef } : {}),
        ...(message ? { commitMessage: message } : {}),
      });
      print(res, res.ok
        ? (res.noChanges ? `No changes to merge for ${res.slug}; cleaned up.` : `Merged ${res.slug} (${res.mergedCommitSha ?? 'ok'}).`)
        : `Merge failed for ${res.slug} [${res.phase ?? 'error'}]: ${res.error ?? 'unknown error'}`);
      return 0;
    }
    if (sub === 'discard') {
      const res = await discardChatWorktree({ repoRoot, sessionId });
      print(res, `Cancelled chat worktree ${res.slug} (worktree=${res.removedWorktree}, branch=${res.removedBranch}).`);
      return 0;
    }
    if (sub === 'batch-promote') {
      const res = await retryPromoteIntegrationBatch(repoRoot, sessionId);
      print(res, res.outcome === 'PROMOTED'
        ? `Promoted integration batch ${sessionId} (${res.mergedCommitSha.slice(0, 7)}).`
        : `Batch promote ${sessionId}: ${res.outcome}`);
      return res.outcome === 'PROMOTED' ? 0 : 1;
    }
    if (sub === 'batch-discard') {
      const res = await discardIntegrationBatch(repoRoot, sessionId, message);
      print(res, `Discarded integration batch ${res.batchId} (staging=${res.removedStagingWorktree}, workers=${res.removedWorkerWorktrees.length}).`);
      return 0;
    }
    throw new Error(`Unknown chat-wt subcommand "${sub}": expected init | status | sync | migrate-specs | review | merge | discard | batch-promote | batch-discard.`);
  }
  if (command === 'proto') {
    // --summary takes a value for knowledge cards, but is a switch for proto state.
    const pos = positionalArgs(rest.filter(arg => arg !== '--summary'));
    const sub = pos[0]?.toLowerCase() ?? 'state';
    const wantJson = rest.includes('--json');
    const protoSessionId = readFlag(rest, '--session')?.trim() || env[CHAT_SESSION_ENV_VAR]?.trim() || undefined;
    const print = (data: unknown, text: string): void => {
      writeOut(wantJson ? `${JSON.stringify(data, null, 2)}\n` : `${text}\n`);
    };
    const readJsonInput = (): Record<string, unknown> => {
      const fileFlag = readFlag(rest, '--file');
      const raw = fileFlag ? fs.readFileSync(fileFlag, 'utf8') : fs.readFileSync(0, 'utf8');
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('Expected JSON object input.');
      }
      return parsed as Record<string, unknown>;
    };
    if (sub === 'state') {
      if (rest.includes('--summary') && !wantJson) {
        writeOut(buildWorldSummary(repoRoot, loadConfig(repoRoot, env), protoSessionId) + '\n');
        return 0;
      }
      const view = getOrchestratorLogicalView(repoRoot, undefined, protoSessionId ? { sessionId: protoSessionId } : undefined);
      print(view, `Protocol State: domains=${view.logicalDomains.length} chatWorktrees=${view.chatWorktrees.length} workOrders=${view.workOrders.length} openAlerts=${view.openAlerts.length} openEscalations=${view.openEscalations.length} pendingHuman=${view.pendingHumanDecisions.length}`);
      return 0;
    }
    if (sub === 'attach-register') {
      const fileFlag = readFlag(rest, '--file')?.trim();
      if (!protoSessionId) throw new Error('proto attach-register requires --session <id> (or CRUCIBLE_CHAT_SESSION_ID).');
      if (!fileFlag) throw new Error('proto attach-register requires --file <path>.');
      const resolvedFile = path.isAbsolute(fileFlag) ? fileFlag : path.resolve(repoRoot, fileFlag);
      const { logicalRef } = registerSessionAttachment(repoRoot, { sessionId: protoSessionId, filePath: resolvedFile });
      print(logicalRef, `Registered ${logicalRef.attachmentId} (${logicalRef.mediaType}, order=${logicalRef.order}, size=${logicalRef.sizeBytes})`);
      return 0;
    }
    if (sub === 'attach-list') {
      if (!protoSessionId) throw new Error('proto attach-list requires --session <id> (or CRUCIBLE_CHAT_SESSION_ID).');
      const attachments = listSessionAttachmentsForOrchestrator(repoRoot, protoSessionId);
      print({ attachments }, `Attachments (${attachments.length}): ${attachments.map((a) => `${a.attachmentId} (${a.mediaType})`).join(', ') || 'none'}`);
      return 0;
    }
    if (sub === 'inspect') {
      if (!protoSessionId) throw new Error('proto inspect requires --session <id> (or CRUCIBLE_CHAT_SESSION_ID).');
      const inp = readJsonInput();
      const attachmentIds = Array.isArray(inp['attachmentIds'])
        ? inp['attachmentIds'].filter((x): x is string => typeof x === 'string')
        : [];
      const question = typeof inp['question'] === 'string' ? inp['question'].trim() : '';
      const compare = inp['compare'] === true;
      const res = await inspectSessionAttachments(repoRoot, {
        sessionId: protoSessionId,
        attachmentIds,
        ...(question ? { question } : {}),
        ...(compare ? { compare: true } : {}),
        config: loadConfig(repoRoot),
        env,
      });
      print(res, `Inspect (${res.status}): ${res.summary}`);
      return res.available ? 0 : 1;
    }
    if (sub === 'issue') {
      const { sessionId: _ignoredSessionId, ...sanitizedInp } = readJsonInput();
      const issueInput = sanitizedInp as unknown as Parameters<typeof issueOrReviseWorkOrder>[1];
      const { reviewPdmInstruction } = await import('./orchestration/triage/pdm-intake.js');
      const { title, purpose, acceptanceCriteria, nonGoals, domainIds } = issueInput;
      await reviewPdmInstruction(repoRoot, env, 'issue', { title, purpose, acceptanceCriteria, nonGoals, domainIds }, deps.reviewPdmInstruction);
      const res = issueOrReviseWorkOrder(repoRoot, {
        ...issueInput,
        ...(protoSessionId ? { sessionId: protoSessionId } : {}),
      });
      print(res, `Issued ${res.workOrder.id} v${res.workOrder.revision} (${res.workOrder.status})`);
      return 0;
    }
    if (sub === 'ruling') {
      const { sessionId: _ignoredSessionId, ...sanitizedRuling } = readJsonInput();
      if (Array.isArray(sanitizedRuling['workOrderRevisions'])) {
        sanitizedRuling['workOrderRevisions'] = sanitizedRuling['workOrderRevisions'].map((rev) => {
          if (!rev || typeof rev !== 'object' || Array.isArray(rev)) return rev;
          const { sessionId: _revSessionId, ...cleanRev } = rev as Record<string, unknown>;
          return cleanRev;
        });
      }
      const rulingInput = sanitizedRuling as unknown as Parameters<typeof recordProductRuling>[1];
      const { reviewPdmInstruction } = await import('./orchestration/triage/pdm-intake.js');
      const { decisionSummary, rationale, criteriaUpdates } = rulingInput;
      await reviewPdmInstruction(repoRoot, env, 'ruling', { decisionSummary, rationale, criteriaUpdates }, deps.reviewPdmInstruction);
      const res = recordProductRuling(repoRoot, {
        ...rulingInput,
        ...(protoSessionId ? { sessionId: protoSessionId } : {}),
      });
      print(res, `Ruling ${res.ruling.id} (${res.ruling.authorityTier}) revised=${res.revisedWorkOrders.length}`);
      return 0;
    }
    if (sub === 'alert') {
      const inp = readJsonInput();
      const res = recordProductQualityAlert(repoRoot, inp as unknown as Parameters<typeof recordProductQualityAlert>[1]);
      print(res, `Alert ${res.id} (${res.status})`);
      return 0;
    }
    if (sub === 'escalate') {
      const inp = readJsonInput();
      const res = recordScopeEscalation(repoRoot, inp as unknown as Parameters<typeof recordScopeEscalation>[1]);
      print(res, `Escalation ${res.id} (${res.status})`);
      return 0;
    }
    if (sub === 'review-result') {
      const inp = readJsonInput();
      const res = recordQualityVerdict(repoRoot, inp as unknown as Parameters<typeof recordQualityVerdict>[1]);
      print(res, `Verdict ${res.verdict.id} (${res.workOrder.status})`);
      return 0;
    }
    if (sub === 'human-request') {
      const inp = readJsonInput();
      const res = requestHumanDecision(repoRoot, inp as unknown as Parameters<typeof requestHumanDecision>[1]);
      print(res, `HumanDecisionRequest ${res.id} (${res.status})`);
      return 0;
    }
    if (sub === 'preview-input' || sub === 'approve-input') {
      if (protoSessionId || env['CRUCIBLE_CHAT_ID']) throw Error('Use the native PdM confirmation.');
      const { reviewInspectionInput } = await import('./governance/scope/approve-input.js');
      const result = await reviewInspectionInput(repoRoot, readJsonInput(), sub === 'approve-input');
      print(result, JSON.stringify(result));
      return 0;
    }
    if (sub === 'human-decide') {
      if (protoSessionId || env['CRUCIBLE_CHAT_ID']) throw new Error('Answer through the native PdM dialog or a human terminal outside chat.');
      const inp = readJsonInput();
      const res = recordHumanDecision(repoRoot, inp as unknown as Parameters<typeof recordHumanDecision>[1]);
      print(res, `HumanDecision ${res.decision.id} (${res.decision.status})`);
      return 0;
    }
    if (sub === 'check-integrate') {
      const workOrderId = reqSlug(pos[1] ?? readFlag(rest, '--slug'), 'proto check-integrate');
      const candidateSha = readFlag(rest, '--commit') ?? '';
      const res = evaluateIntegrationEligibility(repoRoot, { workOrderId, candidateSha });
      print(res, `IntegrationEligibility ${workOrderId}: ${res.status}${res.reasons.length ? ` (${res.reasons.join('; ')})` : ''}`);
      return res.eligible ? 0 : 1;
    }
    if (sub === 'memory-sync') {
      if (!protoSessionId) throw new Error('proto memory-sync requires --session <id> (or CRUCIBLE_CHAT_SESSION_ID).');
      const inp = readJsonInput();
      const rawMessages = Array.isArray(inp['messages']) ? inp['messages'] : [];
      const messages: ChatMemoryMessageInput[] = [];
      for (const item of rawMessages) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
        const rec = item as Record<string, unknown>;
        if (typeof rec['id'] !== 'string' || typeof rec['role'] !== 'string' || typeof rec['markdown'] !== 'string') continue;
        messages.push({
          id: rec['id'],
          role: rec['role'],
          markdown: rec['markdown'],
          ...(typeof rec['createdAt'] === 'string' ? { createdAt: rec['createdAt'] } : {}),
        });
      }
      const maxSummaryChars = typeof inp['maxSummaryChars'] === 'number' && Number.isFinite(inp['maxSummaryChars'])
        ? inp['maxSummaryChars']
        : undefined;
      const res = syncChatSessionMemory(repoRoot, {
        sessionId: protoSessionId,
        messages,
        ...(maxSummaryChars !== undefined ? { maxSummaryChars } : {}),
      });
      print(res, `Memory synced for ${res.sessionId}: entries=${res.entryCount} summaryChars=${res.summaryChars}`);
      return 0;
    }
    if (sub === 'memory-context') {
      if (!protoSessionId) throw new Error('proto memory-context requires --session <id> (or CRUCIBLE_CHAT_SESSION_ID).');
      const inp = readJsonInput();
      const query = typeof inp['query'] === 'string' ? inp['query'] : '';
      const excludeMessageIds = Array.isArray(inp['excludeMessageIds'])
        ? inp['excludeMessageIds'].filter((x): x is string => typeof x === 'string')
        : undefined;
      const coordinatorMode = typeof inp['coordinatorMode'] === 'boolean' ? inp['coordinatorMode'] : undefined;
      const maxSummaryChars = typeof inp['maxSummaryChars'] === 'number' && Number.isFinite(inp['maxSummaryChars'])
        ? inp['maxSummaryChars']
        : undefined;
      const maxRagChars = typeof inp['maxRagChars'] === 'number' && Number.isFinite(inp['maxRagChars'])
        ? inp['maxRagChars']
        : undefined;
      const ragLimit = typeof inp['ragLimit'] === 'number' && Number.isFinite(inp['ragLimit'])
        ? inp['ragLimit']
        : undefined;
      const res = buildChatHandoffContext(repoRoot, {
        sessionId: protoSessionId,
        query,
        ...(excludeMessageIds ? { excludeMessageIds } : {}),
        ...(coordinatorMode !== undefined ? { coordinatorMode } : {}),
        ...(maxSummaryChars !== undefined ? { maxSummaryChars } : {}),
        ...(maxRagChars !== undefined ? { maxRagChars } : {}),
        ...(ragLimit !== undefined ? { ragLimit } : {}),
      });
      print(res, `Memory context for ${res.sessionId}: summaryChars=${res.rollingSummaryMd.length} ragHits=${res.hitCount}`);
      return 0;
    }
    if (sub === 'memory-search') {
      if (!protoSessionId) throw new Error('proto memory-search requires --session <id> (or CRUCIBLE_CHAT_SESSION_ID).');
      const query = (readFlag(rest, '--query') ?? pos[1] ?? '').trim();
      const limitRaw = readFlag(rest, '--limit');
      const limit = limitRaw && /^\d+$/.test(limitRaw) ? Number(limitRaw) : undefined;
      const res = searchChatSessionMemory(repoRoot, {
        sessionId: protoSessionId,
        query,
        ...(limit !== undefined ? { limit } : {}),
        coordinatorMode: !rest.includes('--raw'),
      });
      print(res, `Memory search (${res.sessionId}): ${res.hits.length} hit(s)`);
      return 0;
    }
    if (sub === 'memory-delete') {
      if (!protoSessionId) throw new Error('proto memory-delete requires --session <id> (or CRUCIBLE_CHAT_SESSION_ID).');
      deleteChatSessionMemory(repoRoot, protoSessionId);
      print({ sessionId: protoSessionId, deleted: true }, `Memory deleted for ${protoSessionId}`);
      return 0;
    }
    throw new Error(`Unknown proto subcommand "${sub}".`);
  }
  if (command === 'stats') {
    const slugArg = readFlag(rest, '--slug') ?? pos[0];
    const chatIdArg = readFlag(rest, '--chat-id');
    const sinceArg = readFlag(rest, '--since');
    const limitRaw = readFlag(rest, '--limit');
    const limitTasks = limitRaw && /^\d+$/.test(limitRaw) ? Number(limitRaw) : undefined;
    const report = queryExecutionTelemetry(repoRoot, {
      ...(slugArg ? { slug: slugArg.trim() } : {}),
      ...(chatIdArg ? { chatSessionId: chatIdArg.trim() } : {}),
      ...(sinceArg ? { sinceIso: sinceArg.trim() } : {}),
      ...(limitTasks !== undefined ? { limitTasks } : {}),
    });
    if (rest.includes('--json')) {
      writeOut(`${JSON.stringify(report, null, 2)}\n`);
    } else {
      writeOut(`${renderExecutionTelemetryMarkdown(report)}\n`);
    }
    return 0;
  }
  throw new Error(`Unknown command: ${command}`);
  } finally {
    // Wall-clock CLI watchdog removed.
  }
}

function isCliMain(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    const norm = (p: string): string => {
      const resolved = fs.existsSync(p) ? fs.realpathSync(p) : path.resolve(p);
      return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    };
    return norm(entry) === norm(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isCliMain()) {
  runCli(process.argv.slice(2)).then((code) => { process.exit(code); }).catch((err: unknown) => {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(process.argv[2] === 'forge' ? msg.split(/\r?\n/).slice(0, MAX_FORGE_DIGEST_LINES).join('\n') : msg);
    process.exit(1);
  });
}
