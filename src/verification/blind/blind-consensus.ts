import { getEvaluatorTransportMaxBytes } from './blind-decision.js';
import { buildAuditBundle } from '../review/bundle-builder.js';
import { isPlainObject, resolveProjectPaths } from '../../config.js';
import { formatConsensusOntologyVotingRules } from '../../governance/ontology/ontology-eval-criteria.js';
import { CONSENSUS_ROUND_JSON_SCHEMA, type RunnerRegistry } from '../../execution/runners/process-runner.js';
import { classifyEvaluatorFallbackReason, retryAgyInvocation } from '../../execution/runners/quota-classifier.js';
import type {
  BlindConsensusConfig, BlindConsensusRecord, ConsensusEvaluatorRoundBallot, ConsensusIssueItem,
  ConsensusIssueOutcome, ConsensusIssueVote, ConsensusRoundRecord, ConsensusTwoModelTieBreak,
  ConsensusVoteDecision, CrucibleConfig, EvaluatorConfig, EvaluatorTrialResult, ProviderKind,
  SeverityLevel, TokenUsage,
} from '../../types.js';

const VOTE_DECISIONS = new Set<ConsensusVoteDecision>(['UPHOLD_BLOCKING', 'DOWNGRADE_ADVISORY', 'REJECT_FALSE_POSITIVE']);

export function resolveBlindConsensusConfig(config?: Pick<CrucibleConfig, 'reviewConsensus'>): Required<BlindConsensusConfig> {
  const bc = config?.reviewConsensus;
  return {
    enabled: bc?.enabled ?? false,
    maxRounds: bc?.maxRounds ?? 2,
    includeBlackboxFailures: bc?.includeBlackboxFailures ?? true,
    twoModelTieBreak: bc?.twoModelTieBreak ?? 'block',
  };
}

function truncateText(text: string, maxChars: number): string {
  const trimmed = text.trim();
  return trimmed.length <= maxChars ? trimmed : `${trimmed.slice(0, maxChars)}\n... [truncated]`;
}

function truncateUtf8(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return text;
  const buf = Buffer.from(text, 'utf8');
  if (buf.byteLength <= maxBytes) return text;
  const suffix = '\n... [truncated]';
  const keep = Math.max(0, maxBytes - Buffer.byteLength(suffix, 'utf8'));
  return `${buf.subarray(0, keep).toString('utf8').replace(/\uFFFD+$/, '')}${suffix}`;
}

/** Extracts deterministic canonical issues (C1..Ck) from completed Round 1 evaluator outputs. */
export function extractConsensusIssues(
  results: readonly EvaluatorTrialResult[],
  minBlockingSeverity: SeverityLevel,
  includeBlackboxFailures: boolean,
): ConsensusIssueItem[] {
  const rawIssues: Array<Omit<ConsensusIssueItem, 'issueId'>> = [];
  for (const ev of results) {
    if (ev.status !== 'COMPLETED') continue;
    if (ev.audit) {
      const blocking = ev.audit.findings
        .filter((f) => f.severity >= minBlockingSeverity)
        .sort((a, b) => b.severity - a.severity || a.id.localeCompare(b.id));
      for (const f of blocking) {
        rawIssues.push({
          kind: 'audit-finding',
          sourceEvaluatorId: ev.evaluatorId,
          sourceLabel: ev.label,
          severity: f.severity,
          filePath: f.filePath,
          summary: f.summary,
          action: f.action,
          category: f.category,
          originalFindingId: f.id,
          sourceRecommendation: ev.audit.recommendation,
        });
      }
    }
    if (includeBlackboxFailures && ev.blackbox?.outcome.compiled && ev.blackbox.outcome.failedTests > 0) {
      const out = ev.blackbox.outcome;
      rawIssues.push({
        kind: 'blackbox-failure',
        sourceEvaluatorId: ev.evaluatorId,
        sourceLabel: ev.label,
        severity: minBlockingSeverity,
        filePath: out.generatedTestRelPath,
        summary: `Black-box test suite failed (${out.failedTests} failed / ${out.passedTests} passed).`,
        ...(out.failureSummary ? { failureSummary: truncateText(out.failureSummary, 1500) } : {}),
        testExcerpt: truncateText(ev.blackbox.generated.testFileContent, 2500),
      });
    }
  }
  return rawIssues.map((item, idx) => ({ issueId: `C${idx + 1}`, ...item }));
}

/** Validates and normalizes structured cross-examination votes against expected canonical IDs. */
export function parseConsensusRoundOutput(
  raw: unknown,
  expectedIssueIds: readonly string[],
): { summary: string; votes: ConsensusIssueVote[] } {
  if (!isPlainObject(raw)) throw new Error('Consensus output must be a JSON object.');
  const summary = typeof raw['summary'] === 'string' ? raw['summary'].trim() : '';
  if (!summary) throw new Error('Consensus output requires non-empty summary.');
  if (!Array.isArray(raw['votes'])) throw new Error('Consensus output requires votes array.');

  const expected = new Set(expectedIssueIds);
  const byId = new Map<string, ConsensusIssueVote>();
  for (let i = 0; i < raw['votes'].length; i += 1) {
    const item = raw['votes'][i];
    if (!isPlainObject(item)) throw new Error(`votes[${i}] must be an object.`);
    const issueId = typeof item['issueId'] === 'string' ? item['issueId'].trim() : '';
    const decision = item['decision'];
    const rationale = typeof item['rationale'] === 'string' ? item['rationale'].trim() : '';
    if (!expected.has(issueId)) throw new Error(`votes[${i}].issueId "${issueId}" is not an expected issue.`);
    if (byId.has(issueId)) throw new Error(`Duplicate consensus vote for issueId "${issueId}".`);
    if (typeof decision !== 'string' || !VOTE_DECISIONS.has(decision as ConsensusVoteDecision)) {
      throw new Error(`votes[${i}].decision invalid: ${String(decision)}`);
    }
    if (!rationale) throw new Error(`votes[${i}].rationale must be non-empty.`);
    byId.set(issueId, { issueId, decision: decision as ConsensusVoteDecision, rationale });
  }
  for (const id of expectedIssueIds) {
    if (!byId.has(id)) throw new Error(`Missing consensus vote for issueId "${id}".`);
  }
  return { summary, votes: expectedIssueIds.map((id) => byId.get(id)!) };
}

/** Tallies valid evaluator ballots into deterministic per-issue consensus outcomes. */
export function tallyConsensusOutcomes(
  issues: readonly ConsensusIssueItem[],
  ballots: readonly ConsensusEvaluatorRoundBallot[],
  twoModelTieBreak: ConsensusTwoModelTieBreak,
): { outcomes: ConsensusIssueOutcome[]; unanimous: boolean; status: 'CONVERGED_UNANIMOUS' | 'RESOLVED_MAJORITY' | 'DEADLOCK_TIE_BREAK' } {
  const validBallots = ballots.filter((b) => b.status === 'COMPLETED' && b.votes.length === issues.length);
  let allUnanimous = true;
  let anyTieBroken = false;

  const outcomes: ConsensusIssueOutcome[] = issues.map((issue) => {
    let upholdCount = 0, downgradeCount = 0, rejectCount = 0;
    const voteByEval = new Map<string, ConsensusVoteDecision>();
    for (const b of validBallots) {
      const v = b.votes.find((item) => item.issueId === issue.issueId);
      if (!v) continue;
      voteByEval.set(b.evaluatorId, v.decision);
      if (v.decision === 'UPHOLD_BLOCKING') upholdCount += 1;
      else if (v.decision === 'DOWNGRADE_ADVISORY') downgradeCount += 1;
      else rejectCount += 1;
    }
    const totalVotes = validBallots.length;
    const unanimous = totalVotes > 0 && (upholdCount === totalVotes || upholdCount === 0);
    if (!unanimous) allUnanimous = false;

    let finalDecision: ConsensusVoteDecision;
    let blocking: boolean;
    let tieBrokenBy: ConsensusTwoModelTieBreak | undefined;

    if (upholdCount > totalVotes / 2) {
      blocking = true;
      finalDecision = 'UPHOLD_BLOCKING';
    } else if (downgradeCount + rejectCount > totalVotes / 2) {
      blocking = false;
      finalDecision = rejectCount > downgradeCount ? 'REJECT_FALSE_POSITIVE' : 'DOWNGRADE_ADVISORY';
    } else {
      anyTieBroken = true;
      const reqBallot = twoModelTieBreak === 'required-evaluator' ? validBallots.find((b) => b.required) : undefined;
      const reqDecision = reqBallot ? voteByEval.get(reqBallot.evaluatorId) : undefined;
      if (reqDecision) {
        tieBrokenBy = 'required-evaluator';
        finalDecision = reqDecision;
        blocking = reqDecision === 'UPHOLD_BLOCKING';
      } else {
        tieBrokenBy = 'block';
        finalDecision = 'UPHOLD_BLOCKING';
        blocking = true;
      }
    }

    return {
      issueId: issue.issueId,
      finalDecision,
      blocking,
      upholdCount,
      downgradeCount,
      rejectCount,
      totalVotes,
      unanimous,
      ...(tieBrokenBy ? { tieBrokenBy } : {}),
    };
  });

  const status = allUnanimous ? 'CONVERGED_UNANIMOUS' : anyTieBroken ? 'DEADLOCK_TIE_BREAK' : 'RESOLVED_MAJORITY';
  return { outcomes, unanimous: allUnanimous, status };
}

function formatIssueDossier(issues: readonly ConsensusIssueItem[], minBlockingSeverity: SeverityLevel): string {
  return issues.map((item) => {
    const lines = [
      `### ${item.issueId} [${item.kind}] (from ${item.sourceLabel} / ${item.sourceEvaluatorId}, severity L${item.severity})`,
      `- File: \`${item.filePath}\``,
      `- Summary: ${item.summary}`,
    ];
    if (item.category) lines.push(`- Category: ${item.category}`);
    if (item.sourceRecommendation) lines.push(`- Source Recommendation: ${item.sourceRecommendation}`);
    if (item.action) lines.push(`- Suggested Action: ${item.action}`);
    if (item.failureSummary) lines.push(`- Black-Box Failure Output:\n\`\`\`text\n${item.failureSummary}\n\`\`\``);
    if (item.testExcerpt) lines.push(`- Black-Box Test Excerpt (verify whether test assumption matches spec):\n\`\`\`ts\n${item.testExcerpt}\n\`\`\``);
    return lines.join('\n');
  }).concat(`(Blocking threshold: L${minBlockingSeverity}-L5)`).join('\n\n');
}

function formatPriorBallots(roundNum: number, ballots: readonly ConsensusEvaluatorRoundBallot[]): string {
  const lines = [`## Prior Round ${roundNum} Peer Votes & Rationales`];
  for (const b of ballots) {
    lines.push(`### ${b.label} (${b.evaluatorId}) [${b.status}]`);
    if (b.summary) lines.push(`- Summary: ${b.summary}`);
    for (const v of b.votes) {
      lines.push(`- ${v.issueId}: **${v.decision}** — ${v.rationale}`);
    }
  }
  return lines.join('\n');
}

/** Builds a byte-budgeted cross-examination prompt for consensus voting. */
export function buildConsensusPrompt(params: {
  round: number;
  maxRounds: number;
  minBlockingSeverity: SeverityLevel;
  issues: readonly ConsensusIssueItem[];
  priorRound?: ConsensusRoundRecord;
  auditContext: string;
  ontologyPromptBlock?: string;
  maxBundleBytes: number;
  omitAuditContext?: boolean;
}): string {
  const header = [
    `You are participating in Round ${params.round} of ${params.maxRounds} of the Crucible Blind Panel Cross-Examination.`,
    'Independently verify every claimed blocking issue below against the specification and candidate code/diff.',
    formatConsensusOntologyVotingRules(),
    'Return one vote per canonical issueId with a concise, code-grounded rationale.',
  ].join('\n');

  const dossierSection = `## Blocking Issues Dossier\n\n${formatIssueDossier(params.issues, params.minBlockingSeverity)}`;
  const ontologyBlock = params.ontologyPromptBlock?.trim();
  const resumeNote = params.omitAuditContext
    ? 'Note: The specification and candidate diff are already present in this session context; refer to them directly.'
    : null;
  const priorSection = params.priorRound
    ? formatPriorBallots(params.priorRound.round, params.priorRound.ballots)
    : null;
  const buildSuffix = (opts: { includeOntology: boolean; includePrior: boolean }): string => {
    const parts = [header];
    if (opts.includeOntology && ontologyBlock) parts.push(ontologyBlock);
    if (resumeNote) parts.push(resumeNote);
    parts.push(dossierSection);
    if (opts.includePrior && priorSection) parts.push(priorSection);
    return parts.join('\n\n');
  };

  const unlimited = params.maxBundleBytes <= 0;
  const dynamicSuffix = buildSuffix({ includeOntology: true, includePrior: true });
  const fitSuffixWithoutContext = (): string => {
    if (unlimited || Buffer.byteLength(dynamicSuffix, 'utf8') <= params.maxBundleBytes) {
      return dynamicSuffix;
    }
    const noPrior = buildSuffix({ includeOntology: true, includePrior: false });
    if (Buffer.byteLength(noPrior, 'utf8') <= params.maxBundleBytes) {
      return noPrior;
    }
    // Preserve header + complete Blocking Issues Dossier without silently slicing issues.
    return buildSuffix({ includeOntology: false, includePrior: false });
  };
  if (params.omitAuditContext || !params.auditContext.trim()) {
    return fitSuffixWithoutContext();
  }
  // Place static Specification & Candidate Context first as a cacheable prefix for stateless voters.
  const staticHeading = '## Specification & Candidate Context\n\n';
  if (unlimited) {
    return `${staticHeading}${params.auditContext}\n\n${dynamicSuffix}`;
  }
  const reserveFor = (suffix: string): number =>
    Buffer.byteLength(suffix, 'utf8') + Buffer.byteLength(staticHeading, 'utf8') + 4;
  for (const chosenSuffix of [
    dynamicSuffix,
    buildSuffix({ includeOntology: true, includePrior: false }),
    buildSuffix({ includeOntology: false, includePrior: false }),
  ]) {
    const remainingBytes = Math.max(0, params.maxBundleBytes - reserveFor(chosenSuffix));
    if (remainingBytes >= 128) {
      const boundedContext = truncateUtf8(params.auditContext, remainingBytes);
      return `${staticHeading}${boundedContext}\n\n${chosenSuffix}`;
    }
  }
  return fitSuffixWithoutContext();
}

async function invokeConsensusVoter(params: {
  evResult: EvaluatorTrialResult;
  evConfig: EvaluatorConfig;
  prompt: string;
  expectedIssueIds: readonly string[];
  timeoutMs: number;
  runners: RunnerRegistry;
  env: NodeJS.ProcessEnv;
  resumeConversationId?: string;
  agyRetryDelaysMs?: readonly number[];
  sleep?: (ms: number) => Promise<void>;
}): Promise<{ ballot: ConsensusEvaluatorRoundBallot; conversationId: string | null }> {
  const started = Date.now();
  const runWith = async (provider: ProviderKind, model: string, effort: string) => {
    const res = await params.runners[provider]({
      model, effort, prompt: params.prompt, jsonSchema: CONSENSUS_ROUND_JSON_SCHEMA, timeoutMs: params.timeoutMs, env: params.env,
      ...(params.resumeConversationId ? { resumeConversationId: params.resumeConversationId } : {}),
    });
    const parsed = parseConsensusRoundOutput(res.parsedJson, params.expectedIssueIds);
    return { res, parsed };
  };

  const base = {
    evaluatorId: params.evResult.evaluatorId,
    label: params.evResult.label,
    model: params.evConfig.model,
    required: params.evResult.required,
  };

  try {
    const runPrimary = () => runWith(params.evConfig.provider, params.evConfig.model, params.evConfig.effort);
    const retryOpts = {
      ...(params.agyRetryDelaysMs ? { delaysMs: params.agyRetryDelaysMs } : {}),
      ...(params.sleep ? { sleep: params.sleep } : {}),
    };
    const { res, parsed } = params.evConfig.provider === 'agy'
      ? await retryAgyInvocation(runPrimary, retryOpts)
      : await runPrimary();
    return {
      ballot: {
        ...base,
        provider: params.evConfig.provider,
        status: 'COMPLETED',
        durationMs: Date.now() - started,
        observedModel: res.observedModel,
        quotaReason: null,
        errorMessage: null,
        summary: parsed.summary,
        votes: parsed.votes,
        ...(res.usage ? { usage: res.usage } : {}),
      },
      conversationId: res.conversationId ?? null,
    };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    const fallback = classifyEvaluatorFallbackReason(msg);
    if (fallback.shouldFallback && params.evConfig.quotaFallback) {
      const fb = params.evConfig.quotaFallback;
      try {
        const { res, parsed } = await runWith(fb.provider, fb.model, fb.effort);
        return {
          ballot: {
            ...base,
            provider: fb.provider,
            status: 'COMPLETED',
            durationMs: Date.now() - started,
            observedModel: res.observedModel ?? fb.model,
            fallbackFrom: params.evConfig.provider,
            fallbackReason: fallback.summary,
            quotaReason: null,
            errorMessage: null,
            summary: parsed.summary,
            votes: parsed.votes,
            ...(res.usage ? { usage: res.usage } : {}),
          },
          conversationId: null,
        };
      } catch (fbErr: unknown) {
        const fbMsg = fbErr instanceof Error ? fbErr.message : String(fbErr);
        const combined = `${fallback.summary} (fallback ${fb.provider}/${fb.model} failed: ${fbMsg})`;
        const isDeferred = fallback.isQuotaExhausted && params.evResult.quotaExempt;
        return {
          ballot: {
            ...base,
            provider: params.evConfig.provider,
            status: isDeferred ? 'DEFERRED_QUOTA' : 'ERROR',
            durationMs: Date.now() - started,
            observedModel: null,
            quotaReason: isDeferred ? combined : null,
            errorMessage: isDeferred ? null : combined,
            summary: null,
            votes: [],
          },
          conversationId: null,
        };
      }
    }
    const isDeferred = fallback.isQuotaExhausted && params.evResult.quotaExempt;
    return {
      ballot: {
        ...base,
        provider: params.evConfig.provider,
        status: isDeferred ? 'DEFERRED_QUOTA' : 'ERROR',
        durationMs: Date.now() - started,
        observedModel: null,
        quotaReason: isDeferred ? fallback.summary : null,
        errorMessage: isDeferred ? null : msg,
        summary: null,
        votes: [],
      },
      conversationId: null,
    };
  }
}

/** Runs bounded cross-examination across completed evaluators when blocking issues exist. */
export async function runBlindConsensus(params: {
  repoRoot: string;
  worktreePath: string;
  baseCommitSha: string;
  specRelPath: string;
  specContentOverride?: string;
  results: readonly EvaluatorTrialResult[];
  auditPrompt: string | null;
  ontologyPromptBlock?: string;
  auditSessionIds?: Record<string, string>;
  config: CrucibleConfig;
  runners: RunnerRegistry;
  env: NodeJS.ProcessEnv;
  agyRetryDelaysMs?: readonly number[];
  sleep?: (ms: number) => Promise<void>;
}): Promise<BlindConsensusRecord> {
  const cfg = resolveBlindConsensusConfig(params.config);
  const issues = extractConsensusIssues(params.results, params.config.minBlockingSeverity, cfg.includeBlackboxFailures);
  const completed = params.results.filter((r) => r.status === 'COMPLETED');
  const participatingEvaluators = completed.map((r) => r.evaluatorId);

  const makeSkipped = (status: 'SKIPPED_DISABLED' | 'SKIPPED_UNANIMOUS_APPROVE' | 'SKIPPED_INSUFFICIENT_EVALUATORS'): BlindConsensusRecord => ({
    status,
    roundsExecuted: 0,
    maxRounds: cfg.maxRounds,
    includeBlackboxFailures: cfg.includeBlackboxFailures,
    twoModelTieBreak: cfg.twoModelTieBreak,
    participatingEvaluators,
    issues,
    rounds: [],
    outcomes: [],
  });

  if (!cfg.enabled || cfg.maxRounds <= 0) return makeSkipped('SKIPPED_DISABLED');
  if (issues.length === 0) return makeSkipped('SKIPPED_UNANIMOUS_APPROVE');
  if (completed.length < 2) return makeSkipped('SKIPPED_INSUFFICIENT_EVALUATORS');

  const configuredMax = params.config.maxBundleBytes > 0 ? params.config.maxBundleBytes : Number.POSITIVE_INFINITY;
  const panelConsensusMaxBytes = Math.min(
    configuredMax,
    ...completed.map((ev) => getEvaluatorTransportMaxBytes(ev.provider)),
  );
  let auditContext = params.auditPrompt ?? '';
  if (!auditContext) {
    const paths = resolveProjectPaths(params.repoRoot, params.config);
    const bundle = await buildAuditBundle({
      repoRoot: params.repoRoot,
      worktreePath: params.worktreePath,
      baseCommitSha: params.baseCommitSha,
      specRelPath: params.specRelPath,
      ...(params.specContentOverride !== undefined ? { specContentOverride: params.specContentOverride } : {}),
      maxBundleBytes: panelConsensusMaxBytes,
      minBlockingSeverity: params.config.minBlockingSeverity,
      projectPaths: paths,
      ...(params.config.auditExcludeGlobs ? { auditExcludeGlobs: params.config.auditExcludeGlobs } : {}),
      ...(params.config.auditIncludeTests !== undefined ? { includeTests: params.config.auditIncludeTests } : {}),
      ...(params.ontologyPromptBlock ? { ontologyPromptBlock: params.ontologyPromptBlock } : {}),
    });
    auditContext = bundle.prompt;
  }

  const configById = new Map(params.config.evaluators.map((e) => [e.id, e]));
  const expectedIds = issues.map((i) => i.issueId);
  const rounds: ConsensusRoundRecord[] = [];
  const lastValidByEval = new Map<string, { round: number; ballot: ConsensusEvaluatorRoundBallot }>();
  const sessionIdByEval = new Map<string, string>();
  if (params.auditSessionIds) {
    for (const [evalId, sid] of Object.entries(params.auditSessionIds)) {
      const trimmed = sid?.trim();
      if (trimmed) sessionIdByEval.set(evalId, trimmed);
    }
  }
  let finalTally: ReturnType<typeof tallyConsensusOutcomes> | undefined;

  for (let round = 1; round <= cfg.maxRounds; round += 1) {
    const priorRound = rounds.length > 0 ? rounds[rounds.length - 1]! : undefined;
    const makePrompt = (omitAuditContext: boolean, maxBytes: number) => buildConsensusPrompt({
      round,
      maxRounds: cfg.maxRounds,
      minBlockingSeverity: params.config.minBlockingSeverity,
      issues,
      ...(priorRound ? { priorRound } : {}),
      auditContext,
      ...(params.ontologyPromptBlock ? { ontologyPromptBlock: params.ontologyPromptBlock } : {}),
      maxBundleBytes: maxBytes,
      omitAuditContext,
    });
    const defaultFullPrompt = makePrompt(false, panelConsensusMaxBytes);
    const defaultResumedPrompt = makePrompt(true, panelConsensusMaxBytes);

    const rawBallots = await Promise.all(completed.map(async (evRes) => {
      const evCfg: EvaluatorConfig = configById.get(evRes.evaluatorId) ?? {
        id: evRes.evaluatorId, label: evRes.label, provider: evRes.provider, model: evRes.model,
        effort: evRes.effort, required: evRes.required, quotaExempt: evRes.quotaExempt,
      };
      const voterMaxBytes = Math.min(configuredMax, getEvaluatorTransportMaxBytes(evCfg.provider));
      const fullPrompt = voterMaxBytes === panelConsensusMaxBytes ? defaultFullPrompt : makePrompt(false, voterMaxBytes);
      const resumedPrompt = voterMaxBytes === panelConsensusMaxBytes ? defaultResumedPrompt : makePrompt(true, voterMaxBytes);
      const existingSessionId = sessionIdByEval.get(evRes.evaluatorId);
      if (existingSessionId) {
        const resumed = await invokeConsensusVoter({
          evResult: evRes, evConfig: evCfg, prompt: resumedPrompt, expectedIssueIds: expectedIds,
          timeoutMs: params.config.evaluatorTimeoutMs, runners: params.runners, env: params.env,
          resumeConversationId: existingSessionId,
          ...(params.agyRetryDelaysMs ? { agyRetryDelaysMs: params.agyRetryDelaysMs } : {}),
          ...(params.sleep ? { sleep: params.sleep } : {}),
        });
        if (resumed.ballot.status === 'COMPLETED') {
          if (resumed.conversationId?.trim()) sessionIdByEval.set(evRes.evaluatorId, resumed.conversationId.trim());
          return resumed.ballot;
        }
        if (resumed.ballot.status !== 'DEFERRED_QUOTA') {
          // Non-quota resume error: fall back once to stateless full prefix-cached prompt and drop session ID.
          sessionIdByEval.delete(evRes.evaluatorId);
          const fallbackRun = await invokeConsensusVoter({
            evResult: evRes, evConfig: evCfg, prompt: fullPrompt, expectedIssueIds: expectedIds,
            timeoutMs: params.config.evaluatorTimeoutMs, runners: params.runners, env: params.env,
            ...(params.agyRetryDelaysMs ? { agyRetryDelaysMs: params.agyRetryDelaysMs } : {}),
            ...(params.sleep ? { sleep: params.sleep } : {}),
          });
          if (fallbackRun.ballot.status === 'COMPLETED' && fallbackRun.conversationId?.trim()) {
            sessionIdByEval.set(evRes.evaluatorId, fallbackRun.conversationId.trim());
          }
          return fallbackRun.ballot;
        }
        return resumed.ballot;
      }
      const freshRun = await invokeConsensusVoter({
        evResult: evRes, evConfig: evCfg, prompt: fullPrompt, expectedIssueIds: expectedIds,
        timeoutMs: params.config.evaluatorTimeoutMs, runners: params.runners, env: params.env,
        ...(params.agyRetryDelaysMs ? { agyRetryDelaysMs: params.agyRetryDelaysMs } : {}),
        ...(params.sleep ? { sleep: params.sleep } : {}),
      });
      if (freshRun.ballot.status === 'COMPLETED' && freshRun.conversationId?.trim()) {
        sessionIdByEval.set(evRes.evaluatorId, freshRun.conversationId.trim());
      }
      return freshRun.ballot;
    }));

    const ballots = rawBallots.map((b): ConsensusEvaluatorRoundBallot => {
      if (b.status === 'COMPLETED' && b.votes.length === expectedIds.length) {
        lastValidByEval.set(b.evaluatorId, { round, ballot: b });
        return b;
      }
      const prev = round >= 2 ? lastValidByEval.get(b.evaluatorId) : undefined;
      if (prev) {
        const { usage: _omit, ...prevNoUsage } = prev.ballot;
        return {
          ...prevNoUsage,
          durationMs: b.durationMs,
          carriedForwardFromRound: prev.round,
        };
      }
      return b;
    });

    const isValidBallot = (b: ConsensusEvaluatorRoundBallot): boolean =>
      b.status === 'COMPLETED' && b.votes.length === expectedIds.length;
    const validCount = ballots.filter(isValidBallot).length;
    const failedRequired = ballots.filter((b) => b.required && !isValidBallot(b));
    if (round === 1 && (validCount < 2 || failedRequired.length > 0)) {
      rounds.push({ round, ballots, unanimous: false });
      const reasons = ballots
        .filter((b) => !isValidBallot(b))
        .map((b) => `${b.required ? 'required evaluator ' : ''}${b.evaluatorId}: ${b.errorMessage ?? b.quotaReason ?? b.status}`)
        .join('; ');
      return {
        status: 'FALLBACK_ERROR',
        roundsExecuted: rounds.length,
        maxRounds: cfg.maxRounds,
        includeBlackboxFailures: cfg.includeBlackboxFailures,
        twoModelTieBreak: cfg.twoModelTieBreak,
        participatingEvaluators,
        issues,
        rounds,
        outcomes: [],
        fallbackReason: reasons || `Only ${validCount} valid consensus ballot(s) in Round 1.`,
      };
    }

    const tally = tallyConsensusOutcomes(issues, ballots, cfg.twoModelTieBreak);
    const allBallotsCompleted = ballots.every((b) => b.status === 'COMPLETED');
    const roundUnanimous = tally.unanimous && allBallotsCompleted;
    rounds.push({ round, ballots, unanimous: roundUnanimous });
    const roundStatus = roundUnanimous
      ? 'CONVERGED_UNANIMOUS'
      : tally.status === 'CONVERGED_UNANIMOUS'
        ? 'RESOLVED_MAJORITY'
        : tally.status;
    finalTally = { ...tally, unanimous: roundUnanimous, status: roundStatus };

    if (tally.unanimous) {
      return {
        status: roundStatus,
        roundsExecuted: rounds.length,
        maxRounds: cfg.maxRounds,
        includeBlackboxFailures: cfg.includeBlackboxFailures,
        twoModelTieBreak: cfg.twoModelTieBreak,
        participatingEvaluators,
        issues,
        rounds,
        outcomes: tally.outcomes,
      };
    }
  }

  return {
    status: finalTally!.status,
    roundsExecuted: rounds.length,
    maxRounds: cfg.maxRounds,
    includeBlackboxFailures: cfg.includeBlackboxFailures,
    twoModelTieBreak: cfg.twoModelTieBreak,
    participatingEvaluators,
    issues,
    rounds,
    outcomes: finalTally!.outcomes,
  };
}
