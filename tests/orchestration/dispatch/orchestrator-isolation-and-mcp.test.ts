import * as fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG } from '../../../src/config.js';
import { chatTargetFiles } from '../../../src/governance/scope/explicit-files.js';
import {
  ensureOrchestratorIsolationEnv,
  evaluateOrchestratorPreToolUse,
  formatEagerMcpToolName,
  formatOrchestratorMcpPermissionRule,
  ORCHESTRATOR_MCP_CONTRACT,
  ORCHESTRATOR_MCP_SERVER_NAME,
  ORCHESTRATOR_REGISTERED_MCP_SERVER_ID,
  resolveOrchestratorIsolationDir,
  resolvePluginRegisteredMcpServerId,
  resolveProvisionedPluginMcpServerIds,
} from '../../../src/orchestration/dispatch/orchestrator-isolation.js';
import {
  handleMcpJsonRpcRequest,
  handleMcpJsonRpcRequestAsync,
  ORCHESTRATOR_MCP_TOOL_NAMES,
  ORCHESTRATOR_MCP_TOOLS,
} from '../../../src/orchestration/dispatch/orchestrator-mcp.js';
import { defaultImplWorker } from '../../../src/orchestration/dispatch/orchestrator-runner.js';
import { withStateDb } from '../../../src/infrastructure/database/state-db.js';
import {
  listSessionAttachmentsForOrchestrator,
  registerSessionAttachment,
  resolveOwnedSessionAttachments,
  stageVisualAttachmentsInDir,
  stageWorkOrderAttachmentsInWorktree,
} from '../../../src/intelligence/context/session-attachments.js';
import { inspectSessionAttachments, sanitizeVisualSummaryForOrchestrator } from '../../../src/verification/visual/visual-inspector.js';

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);

const tempDirs: string[] = [];

function makeDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeOntologyRepo(): string {
  const repo = makeDir('crucible-mcp-repo-');
  fs.mkdirSync(path.join(repo, 'docs', 'ontology'), { recursive: true });
  fs.writeFileSync(
    path.join(repo, 'docs', 'ontology', 'core.md'),
    '# Ontology: Core\n- **Status:** active\n- **AppliesTo:** src/**\n## Responsibility\nCore domain.\n',
    'utf8',
  );
  return repo;
}

function callTool(repo: string, id: number, name: string, args: Record<string, unknown>) {
  const res = handleMcpJsonRpcRequest(repo, {
    jsonrpc: '2.0',
    id,
    method: 'tools/call',
    params: { name, arguments: args },
  });
  const result = res?.result as { isError: boolean; content: Array<{ text: string }> };
  return { isError: result.isError, text: result.content[0]?.text ?? '' };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('orchestrator isolation, PreToolUse guard, and stdio MCP server', () => {
  it('provisions an out-of-repo isolation projection directory with single-truth MCP contract', () => {
    const repo = makeDir('crucible-iso-repo-');
    const base = makeDir('crucible-iso-views-');
    const cliPath = path.join(repo, 'dist', 'cli.js');

    const isoDir = resolveOrchestratorIsolationDir(repo, base);
    expect(isoDir.startsWith(base)).toBe(true);
    expect(isoDir.startsWith(repo)).toBe(false);

    const env = ensureOrchestratorIsolationEnv({ repoRoot: repo, cliPath, baseDir: base });
    expect(env.registeredServerId).toBe('crucible-coord_crucible-coord');
    expect(env.registeredServerId).toBe(ORCHESTRATOR_REGISTERED_MCP_SERVER_ID);
    expect(env.mcpPermissionAllowRules).toHaveLength(ORCHESTRATOR_MCP_TOOL_NAMES.length);
    expect(ORCHESTRATOR_MCP_TOOL_NAMES).toContain('coord_inspect');
    expect(ORCHESTRATOR_MCP_TOOL_NAMES).toContain('coord_retry_batch');
    expect(env.mcpPermissionAllowRules).toEqual(
      ORCHESTRATOR_MCP_TOOL_NAMES.map((toolName) =>
        formatOrchestratorMcpPermissionRule(ORCHESTRATOR_REGISTERED_MCP_SERVER_ID, toolName),
      ),
    );
    expect(resolveProvisionedPluginMcpServerIds(env.pluginDir)).toEqual([ORCHESTRATOR_REGISTERED_MCP_SERVER_ID]);

    expect(fs.existsSync(env.hooksJsonPath)).toBe(true);
    expect(fs.existsSync(env.mcpConfigPath)).toBe(true);
    expect(fs.existsSync(env.rulesPath)).toBe(true);
    expect(fs.existsSync(path.join(env.pluginDir, 'plugin.json'))).toBe(true);
    expect(fs.existsSync(path.join(env.pluginDir, 'hooks.json'))).toBe(true);

    const mcpCfg = JSON.parse(fs.readFileSync(env.mcpConfigPath, 'utf8')) as {
      mcpServers: Record<string, { args: string[]; tools?: Record<string, { eager?: boolean }> }>;
    };
    const serverCfg = mcpCfg.mcpServers[ORCHESTRATOR_MCP_SERVER_NAME];
    expect(serverCfg?.args).toContain('coord-mcp');
    for (const toolName of ORCHESTRATOR_MCP_TOOL_NAMES) {
      expect(serverCfg?.tools?.[toolName]).toEqual({ eager: true });
    }

    const rulesText = fs.readFileSync(env.rulesPath, 'utf8');
    expect(rulesText).toContain(ORCHESTRATOR_REGISTERED_MCP_SERVER_ID);
    for (const toolName of ORCHESTRATOR_MCP_TOOL_NAMES) {
      expect(rulesText).toContain(toolName);
    }

    expect(() => resolvePluginRegisteredMcpServerId('', 'srv')).toThrow(/Plugin name/);
    expect(() => resolvePluginRegisteredMcpServerId('plg', ' ')).toThrow(/MCP server name/);
    expect(() => formatEagerMcpToolName('', 'tool')).toThrow(/Registered MCP server ID/);
    expect(() => formatEagerMcpToolName('srv', '')).toThrow(/MCP tool name/);
    expect(() => formatOrchestratorMcpPermissionRule('', 'tool')).toThrow(/Registered MCP server ID/);
    expect(() => formatOrchestratorMcpPermissionRule('srv', ' ')).toThrow(/MCP tool name/);

    // Reject baseDir inside repoRoot
    expect(() => resolveOrchestratorIsolationDir(repo, path.join(repo, 'nested'))).toThrow(/outside repository root/i);
  });

  it('enforces paired allow/deny PreToolUse invariants derived from provisioned plugin & tools/list', () => {
    const repo = makeOntologyRepo();
    const base = makeDir('crucible-iso-views-');
    const env = ensureOrchestratorIsolationEnv({
      repoRoot: repo,
      cliPath: path.join(repo, 'dist', 'cli.js'),
      baseDir: base,
    });

    const resolvedIds = resolveProvisionedPluginMcpServerIds(env.pluginDir);
    expect(resolvedIds).toHaveLength(1);
    const resolvedServerId = resolvedIds[0]!;

    const list = handleMcpJsonRpcRequest(repo, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
    const listedTools = (list?.result as { tools: Array<{ name: string }> }).tools;
    expect(listedTools).toHaveLength(ORCHESTRATOR_MCP_TOOLS.length);
    expect(listedTools.map((t) => t.name)).toEqual([...ORCHESTRATOR_MCP_CONTRACT.toolNames]);

    // Allow: all 6 tools via both call_mcp_tool and eager direct tool name
    for (const tool of listedTools) {
      const expectedRule = [formatOrchestratorMcpPermissionRule(resolvedServerId, tool.name)];
      const viaCallMcp = evaluateOrchestratorPreToolUse(
        JSON.stringify({
          toolCall: {
            name: 'call_mcp_tool',
            args: { ServerName: resolvedServerId, ToolName: tool.name, Arguments: {} },
          },
        }),
      );
      expect(viaCallMcp.decision, `call_mcp_tool allow for ${tool.name}`).toBe('allow');
      expect(viaCallMcp.permissionOverrides, `call_mcp_tool permissionOverrides for ${tool.name}`).toEqual(expectedRule);

      const viaEager = evaluateOrchestratorPreToolUse(
        JSON.stringify({
          toolCall: {
            name: formatEagerMcpToolName(resolvedServerId, tool.name),
            args: {},
          },
        }),
      );
      expect(viaEager.decision, `eager allow for ${tool.name}`).toBe('allow');
      expect(viaEager.permissionOverrides, `eager permissionOverrides for ${tool.name}`).toEqual(expectedRule);
    }

    // Allow: safe UI-only direct tools (without permissionOverrides)
    const askRes = evaluateOrchestratorPreToolUse(JSON.stringify({ toolCall: { name: 'ask_question' } }));
    expect(askRes.decision).toBe('allow');
    expect(askRes.permissionOverrides).toBeUndefined();
    const stepsRes = evaluateOrchestratorPreToolUse(JSON.stringify({ toolCall: { name: 'update_steps' } }));
    expect(stepsRes.decision).toBe('allow');
    expect(stepsRes.permissionOverrides).toBeUndefined();

    // Deny: fail-closed malformed/missing payloads
    const invalidPayloads = [
      '',
      '   ',
      '{bad-json',
      '[]',
      'null',
      JSON.stringify({}),
      JSON.stringify({ toolCall: {} }),
      JSON.stringify({ toolCall: { name: '   ' } }),
    ];
    for (const raw of invalidPayloads) {
      const res = evaluateOrchestratorPreToolUse(raw);
      expect(res.decision, `deny invalid payload: ${raw}`).toBe('deny');
      expect(res.permissionOverrides).toBeUndefined();
    }

    // Deny: non-MCP tools
    const blockedDirectTools = [
      'read_file',
      'write_file',
      'edit_file',
      'run_command',
      'invoke_subagent',
      'list_resources',
      'read_resource',
      'search_web',
    ];
    for (const name of blockedDirectTools) {
      const res = evaluateOrchestratorPreToolUse(JSON.stringify({ toolCall: { name } }));
      expect(res.decision, `deny direct tool ${name}`).toBe('deny');
      expect(res.permissionOverrides).toBeUndefined();
    }

    // Deny: bare server ID regression, other/lookalike servers, invalid/missing ToolName, prefix spoofing
    const deniedMcpCalls: Array<{ label: string; toolCall: Record<string, unknown> }> = [
      {
        label: 'bare un-namespaced server ID',
        toolCall: { name: 'call_mcp_tool', args: { ServerName: 'crucible-coord', ToolName: 'coord_get_state', Arguments: {} } },
      },
      {
        label: 'bare eager tool name',
        toolCall: { name: 'mcp_crucible-o_o_get_world_state', args: {} },
      },
      { label: 'other server', toolCall: { name: 'call_mcp_tool', args: { ServerName: 'other', ToolName: 'coord_get_state' } } },
      { label: 'meshy server', toolCall: { name: 'call_mcp_tool', args: { ServerName: 'meshy', ToolName: 'meshy_list_models' } } },
      { label: 'lookalike server crucible-o_other', toolCall: { name: 'call_mcp_tool', args: { ServerName: 'crucible-o_other', ToolName: 'coord_get_state' } } },
      { label: 'lookalike server suffix', toolCall: { name: 'call_mcp_tool', args: { ServerName: 'crucible-coord_crucible-coord_evil', ToolName: 'coord_get_state' } } },
      { label: 'missing ToolName', toolCall: { name: 'call_mcp_tool', args: { ServerName: resolvedServerId } } },
      { label: 'unknown ToolName read_file', toolCall: { name: 'call_mcp_tool', args: { ServerName: resolvedServerId, ToolName: 'read_file' } } },
      { label: 'suffixed ToolName', toolCall: { name: 'call_mcp_tool', args: { ServerName: resolvedServerId, ToolName: 'o_get_world_state_extra' } } },
      { label: 'whitespace-padded ToolName', toolCall: { name: 'call_mcp_tool', args: { ServerName: resolvedServerId, ToolName: ' coord_get_state ' } } },
      { label: 'prefix spoof mcp_crucible-o_evil_read_file', toolCall: { name: 'mcp_crucible-o_evil_read_file', args: {} } },
      { label: 'prefix spoof mcp_crucible_o_read_file', toolCall: { name: 'mcp_crucible_o_read_file', args: {} } },
      { label: 'prefix spoof mcp_crucible-coord_crucible-coord_read_file', toolCall: { name: 'mcp_crucible-coord_crucible-coord_read_file', args: {} } },
      { label: 'prefix spoof extra suffix', toolCall: { name: 'mcp_crucible-coord_crucible-coord_o_get_world_state_extra', args: {} } },
    ];
    for (const tc of deniedMcpCalls) {
      const res = evaluateOrchestratorPreToolUse(JSON.stringify({ toolCall: tc.toolCall }));
      expect(res.decision, `deny ${tc.label}`).toBe('deny');
      expect(res.permissionOverrides).toBeUndefined();
    }
  });

  it('serves all JSON-RPC 2.0 MCP tools without leaking physical scope globs or file paths', () => {
    const repo = makeOntologyRepo();

    expect(handleMcpJsonRpcRequest(repo, { jsonrpc: '2.0', method: 'notifications/initialized' })).toBeNull();
    const init = handleMcpJsonRpcRequest(repo, { jsonrpc: '2.0', id: 1, method: 'initialize' });
    expect(init?.result).toMatchObject({ serverInfo: { name: ORCHESTRATOR_MCP_SERVER_NAME } });

    const list = handleMcpJsonRpcRequest(repo, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
    expect((list?.result as { tools: unknown[] }).tools).toHaveLength(ORCHESTRATOR_MCP_TOOLS.length);

    const assertBlind = (text: string): void => {
      expect(text).not.toContain('physicalScopeGlobs');
      expect(text).not.toContain('specPath');
      expect(text).not.toContain('src/**');
    };

    const issueRes = callTool(repo, 3, 'coord_issue_task', {
      id: 'mcp-wo',
      title: 'MCP test order',
      purpose: 'Verify MCP tool dispatch.',
      acceptanceCriteria: ['Logical view lists mcp-wo.'],
      domainIds: ['core'],
    });
    expect(issueRes.isError).toBe(false);
    expect(issueRes.text).toContain('mcp-wo');
    assertBlind(issueRes.text);

    const searchRes = callTool(repo, 4, 'coord_search_knowledge', { query: 'mcp-wo' });
    expect(searchRes.isError).toBe(false);
    assertBlind(searchRes.text);

    const rulingRes = callTool(repo, 5, 'coord_record_decision', {
      triggerKind: 'manual',
      affectedWorkOrders: ['mcp-wo'],
      decisionSummary: 'Refine MCP acceptance criterion.',
      rationale: 'Ensure strict logical projection.',
      criteriaUpdates: ['Return logical fields only.'],
      workOrderRevisions: [
        {
          id: 'mcp-wo',
          title: 'MCP test order v2',
          purpose: 'Verify revised MCP tool dispatch.',
          acceptanceCriteria: ['Logical view lists revised mcp-wo.'],
          domainIds: ['core'],
        },
      ],
    });
    expect(rulingRes.isError).toBe(false);
    expect(rulingRes.text).toContain('"revision": 2');
    assertBlind(rulingRes.text);

    const reqHumanRes = callTool(repo, 6, 'coord_request_human_decision', {
      workOrderId: 'mcp-wo',
      affectedWorkOrders: ['mcp-wo'],
      reason: 'Confirm boundary contract.',
      summary: 'Need human approval for test boundary.',
      options: ['Approve', 'Reject'],
    });
    expect(reqHumanRes.isError).toBe(false);
    assertBlind(reqHumanRes.text);
    const reqParsed = JSON.parse(reqHumanRes.text) as { id?: string };
    expect(typeof reqParsed.id).toBe('string');

    const recHumanRes = callTool(repo, 7, 'coord_record_human_decision', {
      requestId: reqParsed.id!, approved: true, decisionSummary: 'Approved for test contract.',
    });
    expect(recHumanRes.isError).toBe(true);
    expect(recHumanRes.text).toContain('Unknown');
    expect(withStateDb(repo, db => db.getProtocolMessage(reqParsed.id!)?.status)).toBe('OPEN');

    const stateRes = callTool(repo, 8, 'coord_get_state', {});
    expect(stateRes.isError).toBe(false);
    expect(stateRes.text).toContain('mcp-wo');
    expect(stateRes.text).toContain('chatWorktrees');
    expect(stateRes.text).toContain('auditBudgetPolicy');
    const stateParsed = JSON.parse(stateRes.text) as { auditBudgetPolicy: { maxRecommendedDomainsPerWorkOrder: number; maxRecommendedCriteriaPerWorkOrder: number; defaultEvaluatorCount: number; maxBundleBytes: number } };
    expect(stateParsed.auditBudgetPolicy).toMatchObject({
      maxRecommendedDomainsPerWorkOrder: 1,
      maxRecommendedCriteriaPerWorkOrder: 3,
      defaultEvaluatorCount: 1,
      maxBundleBytes: 180_000,
    });
    assertBlind(stateRes.text);

    const microParsed = JSON.parse(issueRes.text) as { scopeSizeAdvisory?: string };
    expect(microParsed.scopeSizeAdvisory).toBeUndefined();

    const oversizedRes = callTool(repo, 9, 'coord_issue_task', {
      id: 'oversized-wo',
      title: 'Oversized order',
      purpose: 'Triggers micro-WorkOrder advisory.',
      acceptanceCriteria: ['C1', 'C2', 'C3', 'C4'],
      domainIds: ['core'],
      complexity: 'complex',
    });
    expect(oversizedRes.isError).toBe(false);
    const oversizedParsed = JSON.parse(oversizedRes.text) as { scopeSizeAdvisory?: string };
    expect(oversizedParsed.scopeSizeAdvisory).toContain('Micro-WorkOrder advisory');
    assertBlind(oversizedRes.text);

    withStateDb(repo, (db) => {
      const wo = db.getWorkOrder('mcp-wo')!;
      db.upsertWorkOrder({ ...wo, status: 'MERGED' });
      const itRec = db.getOrchestratorItemBySlug('mcp-wo');
      if (itRec) db.upsertOrchestratorItem({ ...itRec, stage: 'MERGED' });
      const ts = new Date().toISOString();
      db.insertExecutionSpan({
        spanId: 'sp-mcp-run',
        chatSessionId: 's-mcp',
        workOrderId: 'mcp-wo',
        revision: 1,
        parentSpanId: null,
        actor: 'A',
        stage: 'run',
        status: 'PASSED',
        startedAt: ts,
        endedAt: ts,
        durationMs: 60_000,
        inputTokens: 1000,
        cachedTokens: 0,
        outputTokens: 200,
        costJpy: 12.5,
        attemptNo: 1,
        model: 'gemini-4-neon-low',
        detailSummary: 'src/secret.ts edit',
      });
      db.insertExecutionSpan({
        spanId: 'sp-mcp-rev',
        chatSessionId: 's-mcp',
        workOrderId: 'mcp-wo',
        revision: 1,
        parentSpanId: null,
        actor: 'Q',
        stage: 'review_diff',
        status: 'PASSED',
        startedAt: ts,
        endedAt: ts,
        durationMs: 10_000,
        inputTokens: 500,
        cachedTokens: 0,
        outputTokens: 100,
        costJpy: 5.0,
        attemptNo: 1,
        model: 'gemini-4-neon-low',
        detailSummary: null,
      });
    });
    const fbRes = callTool(repo, 10, 'coord_get_state', {});
    expect(fbRes.isError).toBe(false);
    const fbParsed = JSON.parse(fbRes.text) as {
      granularityFeedback?: {
        evaluatedWorkOrderCount: number;
        mergedWorkOrderCount: number;
        lowFirstPassRate: number;
        avgOverheadRatio: number;
        signals: Array<{ kind: string }>;
      };
    };
    expect(fbParsed.granularityFeedback).toMatchObject({
      evaluatedWorkOrderCount: 1,
      mergedWorkOrderCount: 1,
      lowFirstPassRate: 1,
    });
    expect(fbParsed.granularityFeedback!.signals.some((s) => s.kind === 'healthy_sweet_spot')).toBe(true);
    expect(fbRes.text).not.toContain('src/secret.ts');
    assertBlind(fbRes.text);
  });

  it('exposes availableWorkerProfiles and forwards explicit workerProfile (astra/opus) through WorkOrder -> spec -> defaultImplWorker', async () => {
    const repo = makeOntologyRepo();
    fs.writeFileSync(
      path.join(repo, 'crucible.config.json'),
      JSON.stringify({
        ...DEFAULT_CONFIG,
        models: {
          workerProfiles: {
            simple: { provider: 'agy', model: 'gemini-4-neon-low', effort: 'low' },
            astra: { provider: 'codex', model: 'gpt-6.3-astra', effort: 'low', timeoutMs: 1_800_000 },
            opus: { provider: 'claude', model: 'claude-opus-5-6', effort: 'low', timeoutMs: 1_800_000 },
          },
        },
      }),
      'utf8',
    );
    const stateRes = callTool(repo, 1, 'coord_get_state', {});
    expect(stateRes.isError).toBe(false);
    const stateParsed = JSON.parse(stateRes.text) as {
      availableWorkerProfiles?: Array<{ id: string; provider: string; model: string; startingEffort: string }>;
    };
    expect(stateParsed.availableWorkerProfiles).toEqual([
      { id: 'astra', provider: 'codex', model: 'gpt-6.3-astra', startingEffort: 'low' },
      { id: 'opus', provider: 'claude', model: 'claude-opus-5-6', startingEffort: 'low' },
    ]);

    const badRes = callTool(repo, 2, 'coord_issue_task', {
      id: 'bad-profile-wo',
      title: 'Bad profile',
      purpose: 'Reject unknown profile',
      acceptanceCriteria: ['Rejected'],
      domainIds: ['core'],
      workerProfile: 'nonexistent-model',
    });
    expect(badRes.isError).toBe(true);
    expect(badRes.text).toContain('Unknown workerProfile');

    const astraRes = callTool(repo, 3, 'coord_issue_task', {
      id: 'model-3d-asset',
      title: '3D Model Asset',
      purpose: 'Generate 3D asset logic using Codex Astra',
      acceptanceCriteria: ['Exports valid mesh'],
      domainIds: ['core'],
      workerProfile: 'astra',
    });
    expect(astraRes.isError).toBe(false);
    expect(JSON.parse(astraRes.text).workOrder.workerProfile).toBe('astra');
    const astraItem = withStateDb(repo, (db) => db.getOrchestratorItemBySlug('model-3d-asset'));
    expect(astraItem?.workerProfile).toBe('astra');
    expect(fs.readFileSync(path.join(repo, '.crucible-runtime', 'work-orders', 'model-3d-asset.md'), 'utf8')).toContain('- **Worker Profile:** `astra`');

    let forwardedProfile: string | undefined;
    const implOut = await defaultImplWorker(
      {
        item: astraItem!,
        session: {
          id: 'sess-astra',
          itemId: astraItem!.id,
          slug: astraItem!.slug,
          lane: 'impl',
          status: 'RUNNING',
          claimedScopes: astraItem!.scopeGlobs,
          workerRef: null,
          startedAt: new Date().toISOString(),
          endedAt: null,
          note: null,
        },
      },
      { repoRoot: repo, workerRef: 'test' },
      {
        runForge: async (req) => {
          forwardedProfile = req.profile;
          return {
            slug: req.slug,
            worktreePath: repo,
            surgeonSummary: 'ok',
            verification: { targetDir: repo, passed: true, productionFiles: 1, productionLines: 1, maxProductionLines: 0, steps: [] },
            trial: null,
            canMerge: true,
            digest: 'ok',
          };
        },
      },
    );
    expect(implOut.outcome).toBe('COMPLETED');
    expect(forwardedProfile).toBe('astra');
  });

  it('keys isolation dir by sessionId, registers safe raster attachments, and enforces blind coord_inspect with full path redaction', async () => {
    const repo = makeOntologyRepo();
    const base = makeDir('crucible-iso-sess-');
    const cli = path.join(repo, 'dist', 'cli.js');
    const dirA = resolveOrchestratorIsolationDir(repo, base, 'sess-a');
    const dirB = resolveOrchestratorIsolationDir(repo, base, 'sess-b');
    expect(dirA).not.toBe(dirB);
    const envA = ensureOrchestratorIsolationEnv({ repoRoot: repo, cliPath: cli, baseDir: base, sessionId: 'sess-a' });
    const mcpCfgA = JSON.parse(fs.readFileSync(envA.mcpConfigPath, 'utf8')) as { mcpServers: Record<string, { args: string[] }> };
    expect(mcpCfgA.mcpServers[ORCHESTRATOR_MCP_SERVER_NAME]?.args).toEqual(expect.arrayContaining(['--session', 'sess-a']));

    const srcImgA = path.join(repo, 'before-ui.png');
    const srcImgB = path.join(repo, 'after-ui.jpg');
    const svgFile = path.join(repo, 'evil.svg');
    const spoofedPng = path.join(repo, 'spoof.png');
    fs.writeFileSync(srcImgA, PNG_BYTES);
    fs.writeFileSync(srcImgB, JPEG_BYTES);
    fs.writeFileSync(svgFile, '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', 'utf8');
    fs.writeFileSync(spoofedPng, '<?xml version="1.0"?><svg></svg>', 'utf8');

    expect(() => registerSessionAttachment(repo, { sessionId: 'sess-a', filePath: svgFile })).toThrow(/vector/i);
    expect(() => registerSessionAttachment(repo, { sessionId: 'sess-a', filePath: spoofedPng })).toThrow(/safe raster/i);
    const linkPath = path.join(repo, 'link.png');
    try {
      fs.symlinkSync(srcImgA, linkPath);
      expect(() => registerSessionAttachment(repo, { sessionId: 'sess-a', filePath: linkPath })).toThrow(/non-symlink/i);
    } catch { /* symlink privilege may be absent on some Windows hosts */ }

    const regA1 = registerSessionAttachment(repo, { sessionId: 'sess-a', filePath: srcImgA });
    const regA2 = registerSessionAttachment(repo, { sessionId: 'sess-a', filePath: srcImgB });
    const regB1 = registerSessionAttachment(repo, { sessionId: 'sess-b', filePath: srcImgA });

    expect(regA1.logicalRef).toMatchObject({ mediaType: 'image/png', order: 1, sizeBytes: PNG_BYTES.byteLength });
    expect(regA2.logicalRef).toMatchObject({ mediaType: 'image/jpeg', order: 2, sizeBytes: JPEG_BYTES.byteLength });
    expect(regA1.logicalRef.attachmentId).toMatch(/^att_[a-f0-9]+$/);
    expect(JSON.stringify(regA1.logicalRef)).not.toContain('before-ui');
    expect(JSON.stringify(regA1.logicalRef)).not.toContain('.crucible-runtime');

    expect(listSessionAttachmentsForOrchestrator(repo, 'sess-a').map((x) => x.attachmentId)).toEqual([
      regA1.logicalRef.attachmentId,
      regA2.logicalRef.attachmentId,
    ]);
    expect(() => resolveOwnedSessionAttachments(repo, {
      sessionId: 'sess-a',
      attachmentIds: [regB1.logicalRef.attachmentId],
    })).toThrow(/not available in the current session/i);

    const eagerInspectName = formatEagerMcpToolName(ORCHESTRATOR_REGISTERED_MCP_SERVER_ID, 'coord_inspect');
    expect(evaluateOrchestratorPreToolUse(JSON.stringify({ toolCall: { name: eagerInspectName } })).decision).toBe('allow');

    let observedStagingCount = 0;
    let observedStagingDir = '';
    const inspectRes = await handleMcpJsonRpcRequestAsync(
      repo,
      {
        jsonrpc: '2.0',
        id: 10,
        method: 'tools/call',
        params: {
          name: 'coord_inspect',
          arguments: {
            attachmentIds: [regA1.logicalRef.attachmentId, regA2.logicalRef.attachmentId],
            question: 'Compare visual alignment',
            compare: true,
          },
        },
      },
      {
        sessionId: 'sess-a',
        config: { ...DEFAULT_CONFIG, models: { ...DEFAULT_CONFIG.models, inspector: { provider: 'agy', model: 'm', effort: 'low' } } },
        inspectorDeps: {
          inspectorRunner: async (req) => {
            observedStagingCount = req.stagedAttachments.length;
            observedStagingDir = req.stagingDir;
            expect(req.stagedAttachments.every((s) => fs.existsSync(s.stagedPath))).toBe(true);
            return {
              observedModel: 'm/low',
              parsedJson: {
                summary: `Header contrast improved between ${regA1.logicalRef.attachmentId} and ${regA2.logicalRef.attachmentId}. Leak check: ${req.stagingDir} src/ui/header.ts C:\\secret\\file.png C:/secret/fwd.png \\\\server\\share\\x.png file:///C:/secret/u.png \`renderHeader()\` header.png`,
                images: [{
                  attachmentId: regA1.logicalRef.attachmentId,
                  visualTraits: ['Dark surface', 'High contrast button'],
                  uiElements: ['Top header', 'Submit button'],
                  summary: `Initial layout in ${regA1.logicalRef.attachmentId}`,
                }],
                differences: [{
                  fromAttachmentId: regA1.logicalRef.attachmentId,
                  toAttachmentId: regA2.logicalRef.attachmentId,
                  summary: 'Submit button shifted right.',
                  details: ['Increased horizontal gap'],
                }],
              },
            };
          },
        },
      },
    );

    expect(observedStagingCount).toBe(2);
    expect((inspectRes?.result as { isError: boolean }).isError).toBe(false);
    const payloadText = ((inspectRes?.result as { content: Array<{ text: string }> }).content[0]?.text) ?? '';
    expect(payloadText).toContain('"status": "ok"');
    expect(payloadText).toContain(regA1.logicalRef.attachmentId);
    expect(payloadText).toContain(regA2.logicalRef.attachmentId);
    expect(payloadText).toContain('Header contrast improved');
    expect(payloadText).not.toContain(observedStagingDir.replace(/\\/g, '/'));
    expect(payloadText).not.toContain('src/ui/header.ts');
    expect(payloadText).not.toContain('renderHeader()');
    expect(payloadText).not.toContain('header.png');
    expect(payloadText).not.toContain('C:\\secret');
    expect(payloadText).not.toContain('C:/secret');
    expect(payloadText).not.toContain('\\\\server\\share');
    expect(payloadText).not.toContain('file:///C:/secret');

    // Cross-session attachment & spoofed sessionId argument are rejected
    const crossRes = await handleMcpJsonRpcRequestAsync(
      repo,
      {
        jsonrpc: '2.0',
        id: 11,
        method: 'tools/call',
        params: { name: 'coord_inspect', arguments: { attachmentIds: [regB1.logicalRef.attachmentId] } },
      },
      { sessionId: 'sess-a' },
    );
    expect((crossRes?.result as { isError: boolean }).isError).toBe(true);

    const spoofRes = await handleMcpJsonRpcRequestAsync(
      repo,
      {
        jsonrpc: '2.0',
        id: 111,
        method: 'tools/call',
        params: { name: 'coord_inspect', arguments: { sessionId: 'sess-b', attachmentIds: [regB1.logicalRef.attachmentId] } },
      },
      { sessionId: 'sess-a' },
    );
    expect((spoofRes?.result as { isError: boolean }).isError).toBe(true);

    // Existing text/workspace coord_inspect({ question }) still dispatches cleanly
    const codeInspectRes = await handleMcpJsonRpcRequestAsync(
      repo,
      {
        jsonrpc: '2.0',
        id: 112,
        method: 'tools/call',
        params: { name: 'coord_inspect', arguments: { question: 'How is billing computed?' } },
      },
      {
        sessionId: 'sess-a',
        inspectFn: async () => ({
          logical: {
            inspectionId: 'insp_code',
            targetScope: 'repo_main',
            worktreeId: null,
            observedAt: '2026-12-24T00:00:00.000Z',
            confidence: 'high',
            logicalSummary: 'Totals follow contract.',
            logicalFindings: [],
            evidenceDeliveredToHuman: true,
            evidenceCount: 1,
          },
          evidence: {
            inspectionId: 'insp_code',
            sessionId: 'sess-a',
            worktreeId: null,
            targetScope: 'repo_main',
            question: 'How is billing computed?',
            observedAt: '2026-12-24T00:00:00.000Z',
            confidence: 'high',
            humanReportMarkdown: 'Evidence',
            evidenceRefs: [],
            reportRelPath: '.crucible-runtime/inspections/insp_code.md',
          },
        }),
      },
    );
    expect((codeInspectRes?.result as { isError: boolean }).isError).toBe(false);
    expect(((codeInspectRes?.result as { content: Array<{ text: string }> }).content[0]?.text) ?? '').toContain('Totals follow contract.');

    // Non-image-capable backend (claude) honestly reports unavailable
    const unavailableRes = await inspectSessionAttachments(repo, {
      sessionId: 'sess-a',
      attachmentIds: [regA1.logicalRef.attachmentId],
      config: { ...DEFAULT_CONFIG, models: { ...DEFAULT_CONFIG.models, inspector: { provider: 'claude', model: 'c', effort: 'high' } } },
    });
    expect(unavailableRes.status).toBe('unavailable');
    expect(unavailableRes.available).toBe(false);
    expect(unavailableRes.reason).toMatch(/cannot process image/i);
    expect(unavailableRes.images).toEqual([]);

    const sanitized = sanitizeVisualSummaryForOrchestrator(
      'Check att_0123456789ab (image/png) vs /tmp/foo/bar.png and C:/Users/me/a.png and .crucible-runtime\\x\\y.png and src/view.ts `draw()`',
      ['/tmp/foo/bar.png'],
    );
    expect(sanitized).toContain('att_0123456789ab');
    expect(sanitized).toContain('image/png');
    expect(sanitized).not.toContain('/tmp/foo/bar.png');
    expect(sanitized).not.toContain('C:/Users/me/a.png');
    expect(sanitized).not.toContain('.crucible-runtime\\x\\y.png');
    expect(sanitized).not.toContain('src/view.ts');
    expect(sanitized).not.toContain('draw()');

    // Explicit options.env without CRUCIBLE_CHAT_SESSION_ID fails closed even if host process.env has one
    const prevProcSession = process.env['CRUCIBLE_CHAT_SESSION_ID'];
    process.env['CRUCIBLE_CHAT_SESSION_ID'] = 'sess-a';
    try {
      const envIsolatedRes = await handleMcpJsonRpcRequestAsync(
        repo,
        {
          jsonrpc: '2.0',
          id: 12,
          method: 'tools/call',
          params: { name: 'coord_inspect', arguments: { attachmentIds: [regA1.logicalRef.attachmentId] } },
        },
        { env: {} },
      );
      expect((envIsolatedRes?.result as { isError: boolean }).isError).toBe(true);
      expect(((envIsolatedRes?.result as { content: Array<{ text: string }> }).content[0]?.text) ?? '').toMatch(/trusted sessionId/i);

      const stateNoSessionRes = await handleMcpJsonRpcRequestAsync(
        repo,
        {
          jsonrpc: '2.0',
          id: 13,
          method: 'tools/call',
          params: { name: 'coord_get_state', arguments: {} },
        },
        { env: {} },
      );
      const stateText = ((stateNoSessionRes?.result as { content: Array<{ text: string }> }).content[0]?.text) ?? '';
      expect(stateText).not.toContain(regA1.logicalRef.attachmentId);
    } finally {
      if (prevProcSession === undefined) delete process.env['CRUCIBLE_CHAT_SESSION_ID'];
      else process.env['CRUCIBLE_CHAT_SESSION_ID'] = prevProcSession;
    }

    // Junction/symlink on staging path is rejected before rmSync or copyFileSync
    const wtFake = makeDir('crucible-wt-sym-');
    const outsideVictim = makeDir('crucible-outside-victim-');
    const victimFile = path.join(outsideVictim, 'keep.txt');
    fs.writeFileSync(victimFile, 'DO_NOT_DELETE', 'utf8');
    const symType = process.platform === 'win32' ? 'junction' : 'dir';
    fs.symlinkSync(outsideVictim, path.join(wtFake, '.crucible-runtime'), symType);

    const resolvedA = resolveOwnedSessionAttachments(repo, {
      sessionId: 'sess-a',
      attachmentIds: [regA1.logicalRef.attachmentId],
    });
    expect(() => stageVisualAttachmentsInDir(wtFake, '.crucible-runtime/work-order-attachments/demo/v1', resolvedA)).toThrow(/symlink|escapes/i);
    await expect(stageWorkOrderAttachmentsInWorktree(wtFake, 'demo', 1, resolvedA)).rejects.toThrow(/symlink|escapes/i);
    expect(fs.existsSync(victimFile)).toBe(true);
    expect(fs.readFileSync(victimFile, 'utf8')).toBe('DO_NOT_DELETE');
  });

  it('allows only crucible-coord_crucible-coord and its registered coord_* tools while denying legacy crucible-o/o_* and non-MCP tools', () => {
    const coordTools = [
      'coord_get_state',
      'coord_inspect',
      'coord_search_knowledge',
      'coord_issue_task',
      'coord_record_decision',
      'coord_request_human_decision',
    ];
    for (const toolName of coordTools) {
      const eager = evaluateOrchestratorPreToolUse(JSON.stringify({
        toolCall: { name: `mcp_crucible-coord_crucible-coord_${toolName}`, args: {} },
      }));
      expect(eager.decision, `eager ${toolName}`).toBe('allow');
      const lazy = evaluateOrchestratorPreToolUse(JSON.stringify({
        toolCall: { name: 'call_mcp_tool', args: { ServerName: 'crucible-coord_crucible-coord', ToolName: toolName, Arguments: {} } },
      }));
      expect(lazy.decision, `lazy ${toolName}`).toBe('allow');
    }
    const deniedCases = [
      { toolCall: { name: 'mcp_crucible-coord_crucible-coord_coord_record_human_decision', args: {} } },
      { toolCall: { name: 'call_mcp_tool', args: { ServerName: 'crucible-coord_crucible-coord', ToolName: 'coord_record_human_decision', Arguments: {} } } },
      { toolCall: { name: 'mcp_crucible-o_crucible-o_o_get_world_state', args: {} } },
      { toolCall: { name: 'call_mcp_tool', args: { ServerName: 'crucible-o_crucible-o', ToolName: 'o_get_world_state', Arguments: {} } } },
      { toolCall: { name: 'call_mcp_tool', args: { ServerName: 'crucible-coord', ToolName: 'coord_get_state', Arguments: {} } } },
      { toolCall: { name: 'call_mcp_tool', args: { ServerName: 'crucible-coord_crucible-coord', ToolName: 'o_get_world_state', Arguments: {} } } },
      { toolCall: { name: 'read_file', args: { Path: 'src/cli.ts' } } },
    ];
    for (const payload of deniedCases) {
      expect(evaluateOrchestratorPreToolUse(JSON.stringify(payload)).decision).toBe('deny');
    }
  });

  it('orders alerts first, caps terminal history by default, and supports section slices in coord_get_state', () => {
    const repo = makeOntologyRepo();
    withStateDb(repo, (db) => {
      for (let i = 1; i <= 13; i += 1) {
        const id = `hist-wo-${String(i).padStart(2, '0')}`;
        const ts = new Date(Date.UTC(2026, 0, i, 12, 0, 0)).toISOString();
        db.upsertWorkOrder({
          id,
          revision: 1,
          title: `Historical ${i}`,
          purpose: 'Completed work.',
          acceptanceCriteria: ['Done.'],
          domainIds: ['core'],
          publicContracts: [],
          physicalScopeGlobs: ['src/**'],
          dependsOn: [],
          nonGoals: [],
          attachmentIds: [],
          status: 'MERGED',
          rulingRef: null,
          complexity: 'simple',
          baselineHash: `hash-${i}`,
          sessionId: null,
          createdAt: ts,
          updatedAt: ts,
        });
      }
      const activeTs = new Date(Date.UTC(2026, 0, 1, 0, 0, 0)).toISOString();
      db.upsertWorkOrder({
        id: 'active-wo',
        revision: 1,
        title: 'Active task',
        purpose: 'Still active.',
        acceptanceCriteria: ['Passes.'],
        domainIds: ['core'],
        publicContracts: [],
        physicalScopeGlobs: ['src/**'],
        dependsOn: [],
        nonGoals: [],
        attachmentIds: [],
        status: 'ACTIVE',
        rulingRef: null,
        complexity: 'simple',
        baselineHash: 'hash-active',
        sessionId: null,
        createdAt: activeTs,
        updatedAt: activeTs,
      });
      db.upsertProtocolMessage({
        id: 'alert-top',
        kind: 'product_quality_alert',
        workOrderId: 'active-wo',
        revision: 1,
        baselineHash: null,
        headSha: null,
        status: 'OPEN',
        payloadJson: JSON.stringify({ summary: 'Batch review FIX reason visible at top' }),
        createdAt: activeTs,
        updatedAt: activeTs,
      });
    });

    const compactRes = callTool(repo, 100, 'coord_get_state', {});
    expect(compactRes.isError).toBe(false);
    const compact = JSON.parse(compactRes.text) as Record<string, unknown>;
    const keys = Object.keys(compact);
    expect(keys.indexOf('openAlerts')).toBe(0);
    expect(keys.indexOf('openEscalations')).toBe(1);
    expect(keys.indexOf('pendingHumanDecisions')).toBe(2);
    expect(keys.indexOf('openAlerts')).toBeLessThan(keys.indexOf('workOrders'));
    expect(keys.indexOf('openAlerts')).toBeLessThan(keys.indexOf('essentialPurpose'));
    expect(keys.indexOf('openAlerts')).toBeLessThan(keys.indexOf('logicalDomains'));

    const compactWos = compact['workOrders'] as Array<{ id: string }>;
    expect(compactWos).toHaveLength(11);
    expect(compactWos.some((w) => w.id === 'active-wo')).toBe(true);
    expect(compactWos.some((w) => w.id === 'hist-wo-13')).toBe(true);
    expect(compactWos.some((w) => w.id === 'hist-wo-01')).toBe(false);

    const fullRes = callTool(repo, 101, 'coord_get_state', { includeHistory: true });
    expect(fullRes.isError).toBe(false);
    const fullWos = (JSON.parse(fullRes.text) as { workOrders: Array<{ id: string }> }).workOrders;
    expect(fullWos).toHaveLength(14);

    const alertsRes = callTool(repo, 102, 'coord_get_state', { section: 'alerts' });
    expect(alertsRes.isError).toBe(false);
    const alerts = JSON.parse(alertsRes.text) as Record<string, unknown>;
    expect(Object.keys(alerts)).toEqual(['openAlerts', 'openEscalations', 'pendingHumanDecisions', 'recentVerdicts']);
    expect((alerts['openAlerts'] as Array<{ id: string }>)[0]?.id).toBe('alert-top');

    const tasksRes = callTool(repo, 103, 'coord_get_state', { section: 'tasks' });
    expect(tasksRes.isError).toBe(false);
    const tasks = JSON.parse(tasksRes.text) as Record<string, unknown>;
    expect(tasks).toHaveProperty('chatWorktrees');
    expect(tasks).toHaveProperty('workOrders');
    expect(tasks).not.toHaveProperty('logicalDomains');

    const domainsRes = callTool(repo, 104, 'coord_get_state', { section: 'domains' });
    expect(domainsRes.isError).toBe(false);
    const domains = JSON.parse(domainsRes.text) as Record<string, unknown>;
    expect(domains).toHaveProperty('essentialPurpose');
    expect(domains).toHaveProperty('logicalDomains');
    expect(domains).toHaveProperty('auditBudgetPolicy');
    expect(domains).not.toHaveProperty('workOrders');
    expect(domainsRes.text).not.toContain('src/**');
  });

  it('supports coord_retry_batch (open-alert gate, cross-session denial, auto-select, sanitization) and coord_record_decision retryBatchOnly/cancelledStagedWarnings', async () => {
    const repo = makeOntologyRepo();
    fs.writeFileSync(path.join(repo, 'ESSENTIAL.md'), '# Essential\nRetry batch MCP test.\n', 'utf8');
    const sessionId = 's-mcp-batch';
    const otherSessionId = 's-mcp-other';
    const now = new Date().toISOString();

    const issueA = await handleMcpJsonRpcRequestAsync(
      repo,
      {
        jsonrpc: '2.0',
        id: 201,
        method: 'tools/call',
        params: {
          name: 'coord_issue_task',
          arguments: { id: 'mb-a', title: 'MB A', purpose: 'Task A', acceptanceCriteria: ['A done'], domainIds: ['core'] },
        },
      },
      { sessionId },
    );
    expect((issueA?.result as { isError: boolean }).isError).toBe(false);
    const issueB = await handleMcpJsonRpcRequestAsync(
      repo,
      {
        jsonrpc: '2.0',
        id: 202,
        method: 'tools/call',
        params: {
          name: 'coord_issue_task',
          arguments: { id: 'mb-b', title: 'MB B', purpose: 'Task B', acceptanceCriteria: ['B done'], domainIds: ['core'] },
        },
      },
      { sessionId },
    );
    expect((issueB?.result as { isError: boolean }).isError).toBe(false);

    const batchId = withStateDb(repo, (db) => {
      const itA = db.getOrchestratorItemBySlug('mb-a')!;
      const itB = db.getOrchestratorItemBySlug('mb-b')!;
      const b = db.getIntegrationBatch(itA.integrationBatchId!)!;
      db.upsertIntegrationBatch({
        ...b,
        stagingSlug: 'stage-mb',
        stagingBranch: 'crucible/stage-mb',
        stagedSlugs: ['mb-a', 'mb-b'],
        status: 'FAILED',
        failureReason: 'src/internal/secret.ts failed',
        triageAttempts: 1,
        updatedAt: now,
      });
      db.setCache(`batch_ever_staged:${b.batchId}`, JSON.stringify(['mb-a', 'mb-b']), now);
      db.upsertOrchestratorItem({ ...itA, stage: 'BLOCKED', blockedReason: 'HOLD (alert-mb): batch fail', updatedAt: now });
      db.upsertOrchestratorItem({ ...itB, stage: 'BLOCKED', blockedReason: 'HOLD (alert-mb): batch fail', updatedAt: now });
      db.upsertWorkOrder({ ...db.getWorkOrder('mb-a')!, status: 'PAUSED', updatedAt: now });
      db.upsertWorkOrder({ ...db.getWorkOrder('mb-b')!, status: 'PAUSED', updatedAt: now });
      db.upsertProtocolMessage({
        id: 'alert-mb',
        kind: 'product_quality_alert',
        workOrderId: 'mb-a',
        revision: 1,
        baselineHash: null,
        headSha: null,
        status: 'OPEN',
        payloadJson: JSON.stringify({
          category: 'non-convergence',
          affectedWorkOrders: ['mb-a', 'mb-b'],
          affectedDomains: ['core'],
          productImpactSummary: 'Batch integration review failed.',
          contractGap: 'Needs retry.',
          integrationBatchId: b.batchId,
          batchPhase: 'review',
        }),
        createdAt: now,
        updatedAt: now,
      });
      return b.batchId;
    });

    // Sync dispatch rejects coord_retry_batch clearly.
    const syncCall = handleMcpJsonRpcRequest(repo, {
      jsonrpc: '2.0',
      id: 203,
      method: 'tools/call',
      params: { name: 'coord_retry_batch', arguments: { batchId } },
    });
    expect((syncCall?.result as { isError: boolean }).isError).toBe(true);

    // Cross-session retry is denied.
    const crossSession = await handleMcpJsonRpcRequestAsync(
      repo,
      {
        jsonrpc: '2.0',
        id: 204,
        method: 'tools/call',
        params: { name: 'coord_retry_batch', arguments: { batchId } },
      },
      { sessionId: otherSessionId },
    );
    expect((crossSession?.result as { isError: boolean }).isError).toBe(true);
    expect((crossSession?.result as { content: Array<{ text: string }> }).content[0]?.text).toContain('Cross-session');

    // Open alert blocks coord_retry_batch.
    const blockedByAlert = await handleMcpJsonRpcRequestAsync(
      repo,
      {
        jsonrpc: '2.0',
        id: 205,
        method: 'tools/call',
        params: { name: 'coord_retry_batch', arguments: {} },
      },
      { sessionId },
    );
    expect((blockedByAlert?.result as { isError: boolean }).isError).toBe(true);
    expect((blockedByAlert?.result as { content: Array<{ text: string }> }).content[0]?.text).toContain('alert-mb');

    // Resolve alert via coord_record_decision({ retryBatchOnly: true }) -> preserves staged tasks.
    const resolveRes = await handleMcpJsonRpcRequestAsync(
      repo,
      {
        jsonrpc: '2.0',
        id: 206,
        method: 'tools/call',
        params: {
          name: 'coord_record_decision',
          arguments: {
            triggerKind: 'product_quality_alert',
            triggerId: 'alert-mb',
            affectedWorkOrders: ['mb-a', 'mb-b'],
            decisionSummary: 'Retry batch review without re-implementing.',
            rationale: 'Both slices already approved.',
            retryBatchOnly: true,
          },
        },
      },
      { sessionId },
    );
    expect((resolveRes?.result as { isError: boolean }).isError).toBe(false);
    const resolveParsed = JSON.parse((resolveRes?.result as { content: Array<{ text: string }> }).content[0]?.text ?? '{}') as {
      preservedStagedWorkOrders?: string[];
      retryableBatchIds?: string[];
    };
    expect(resolveParsed.preservedStagedWorkOrders).toEqual(['mb-a', 'mb-b']);
    expect(resolveParsed.retryableBatchIds).toEqual([batchId]);

    // Auto-select session batch and sanitize physical paths in READY_TO_PROMOTE / INTEGRATION_FAILED outputs.
    const retriedFail = await handleMcpJsonRpcRequestAsync(
      repo,
      {
        jsonrpc: '2.0',
        id: 207,
        method: 'tools/call',
        params: { name: 'coord_retry_batch', arguments: {} },
      },
      {
        sessionId,
        retryBatchFn: async (r, id) => ({
          outcome: 'READY_TO_PROMOTE',
          batch: withStateDb(r, (db) => db.getIntegrationBatch(id)!),
          dirtyFiles: ['src/secret-dirty.ts'],
          error: 'Chat worktree dirty at src/secret-dirty.ts',
        }),
      },
    );
    expect((retriedFail?.result as { isError: boolean }).isError).toBe(false);
    const failText = (retriedFail?.result as { content: Array<{ text: string }> }).content[0]?.text ?? '';
    expect(failText).toContain('"dirtyFileCount": 1');
    expect(failText).not.toContain('src/secret-dirty.ts');

    // Successful retry via injected retryBatchFn.
    const retriedOk = await handleMcpJsonRpcRequestAsync(
      repo,
      {
        jsonrpc: '2.0',
        id: 208,
        method: 'tools/call',
        params: { name: 'coord_retry_batch', arguments: {} },
      },
      {
        sessionId,
        retryBatchFn: async (r, id) => ({
          outcome: 'PROMOTED',
          batch: { ...withStateDb(r, (db) => db.getIntegrationBatch(id)!), status: 'PROMOTED' },
          mergedCommitSha: 'abcdef1234567',
          targetBranch: `crucible/chat-${sessionId}`,
          promotedSlugs: ['mb-a', 'mb-b'],
        }),
      },
    );
    expect((retriedOk?.result as { isError: boolean }).isError).toBe(false);
    expect(JSON.parse((retriedOk?.result as { content: Array<{ text: string }> }).content[0]?.text ?? '{}')).toMatchObject({
      outcome: 'PROMOTED',
      batchId,
      status: 'PROMOTED',
      promotedSlugs: ['mb-a', 'mb-b'],
    });

    // Cancelling one already-staged task emits cancelledStagedWarnings without physical paths.
    const cancelRes = await handleMcpJsonRpcRequestAsync(
      repo,
      {
        jsonrpc: '2.0',
        id: 209,
        method: 'tools/call',
        params: {
          name: 'coord_record_decision',
          arguments: {
            triggerKind: 'manual',
            affectedWorkOrders: ['mb-a'],
            decisionSummary: 'Cancel mb-a.',
            rationale: 'No longer needed.',
            cancelWorkOrderIds: ['mb-a'],
          },
        },
      },
      { sessionId },
    );
    expect((cancelRes?.result as { isError: boolean }).isError).toBe(false);
    const cancelParsed = JSON.parse((cancelRes?.result as { content: Array<{ text: string }> }).content[0]?.text ?? '{}') as {
      cancelledStagedWarnings?: string[];
    };
    expect(cancelParsed.cancelledStagedWarnings?.[0]).toContain('mb-a');
    expect(cancelParsed.cancelledStagedWarnings?.[0]).not.toContain('src/');
  });

  it('real child-process contract: coord-mcp stdio NDJSON framing and coord-guard hook allow/deny', async () => {
    const { spawn } = await import('node:child_process');
    const cliEntry = path.resolve(process.cwd(), 'dist', 'cli.js');
    expect(fs.existsSync(cliEntry)).toBe(true);

    const repo = makeOntologyRepo();
    fs.mkdirSync(path.join(repo, 'docs', 'ontology'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'ESSENTIAL.md'), '# Essential\nReal MCP contract test.\n', 'utf8');
    fs.writeFileSync(
      path.join(repo, 'docs', 'ontology', 'core.md'),
      '# Ontology: Core\n- **Status:** active\n- **AppliesTo:** src/**\n## Responsibility\nCore\n',
      'utf8',
    );

    // 1) coord-mcp real stdio child process
    const mcpOut = await new Promise<{ stdout: string; stderr: string; code: number | null }>((resolve, reject) => {
      const child = spawn(process.execPath, [cliEntry, 'coord-mcp', '--repo', repo], {
        cwd: repo,
        stdio: ['pipe', 'pipe', 'pipe'],
        shell: false,
        windowsHide: true,
      });
      let stdout = '';
      let stderr = '';
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (c: string) => { stdout += c; });
      child.stderr.on('data', (c: string) => { stderr += c; });
      child.on('error', reject);
      child.on('close', (code) => resolve({ stdout, stderr, code }));
      const requests = [
        { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } } },
        { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
        { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'coord_get_state', arguments: { section: 'all' } } },
      ];
      for (const req of requests) child.stdin.write(`${JSON.stringify(req)}\n`);
      child.stdin.end();
    });
    expect(mcpOut.code).toBe(0);
    const lines = mcpOut.stdout.trim().split(/\r?\n/).filter(Boolean);
    expect(lines.length).toBe(3);
    const parsedLines = lines.map((l) => JSON.parse(l) as { jsonrpc?: string; id?: number; result?: Record<string, unknown> });
    for (const msg of parsedLines) expect(msg.jsonrpc).toBe('2.0');
    const toolsMsg = parsedLines.find((m) => m.id === 2);
    const toolNames = ((toolsMsg?.result?.['tools'] as Array<{ name: string }> | undefined) ?? []).map((t) => t.name);
    expect(toolNames).toContain('coord_get_state');
    expect(toolNames).toContain('coord_capture');
    expect(toolNames).toContain('coord_retry_batch');
    const stateMsg = parsedLines.find((m) => m.id === 3);
    expect(stateMsg?.result?.['isError']).toBe(false);

    // 2) coord-guard real child process (deny write_file, allow mcp__crucible-coord__coord_get_state)
    const runGuard = (payload: unknown): Promise<{ stdout: string; code: number | null }> =>
      new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [cliEntry, 'coord-guard', '--repo', repo], {
          cwd: repo,
          stdio: ['pipe', 'pipe', 'pipe'],
          shell: false,
          windowsHide: true,
        });
        let stdout = '';
        child.stdout.setEncoding('utf8');
        child.stdout.on('data', (c: string) => { stdout += c; });
        child.on('error', reject);
        child.on('close', (code) => resolve({ stdout, code }));
        child.stdin.write(JSON.stringify(payload));
        child.stdin.end();
      });

    const denyRes = await runGuard({ toolCall: { name: 'write_file', args: { Path: 'src/index.ts' } } });
    expect(denyRes.code).toBe(0);
    expect((JSON.parse(denyRes.stdout.trim()) as { decision: string }).decision).toBe('deny');

    const allowRes = await runGuard({ toolCall: { name: formatEagerMcpToolName(ORCHESTRATOR_REGISTERED_MCP_SERVER_ID, 'coord_get_state'), args: {} } });
    expect(allowRes.code).toBe(0);
    expect((JSON.parse(allowRes.stdout.trim()) as { decision: string }).decision).toBe('allow');
  });

  it('requires a reason for a full domain even on a single task and records the selected grants', () => {
    const repo = makeOntologyRepo();
    fs.appendFileSync(path.join(repo, 'docs/ontology/core.md'), [
      '## Subscopes', '- all | Everything | src/**', '- ui | Display | src/ui/**',
      '- checks | Tests | src/test/**', '',
    ].join('\n'));
    for (const dir of ['ui', 'test', 'other']) {
      fs.mkdirSync(path.join(repo, 'src', dir), { recursive: true });
      fs.writeFileSync(path.join(repo, 'src', dir, 'a.ts'), '');
    }
    for (const args of [['init', '-q'], ['add', 'src']]) {
      execFileSync('git', args, { cwd: repo, windowsHide: true });
    }
    const issue = (id: string, options = {}) => callTool(repo, 1, 'coord_issue_task', {
      id, title: 'Display', purpose: 'Display totals', acceptanceCriteria: ['Correct totals'],
      domainIds: ['core'], complexity: 'simple', ...options,
    });
    const rejection = issue('display');
    expect(rejection.isError).toBe(true);
    expect(rejection.text).toContain('fullDomainReason');
    expect(rejection.text).toContain('Candidate IDs: ui, checks');
    expect(rejection.text).not.toContain('src/');
    const lookup = JSON.parse(/coord_get_state\((.*?)\)/.exec(rejection.text)![1]!);
    const focused = callTool(repo, 2, 'coord_get_state', lookup);
    expect(focused.isError).toBe(false);
    expect(focused.text).not.toContain('src/');
    expect(JSON.parse(focused.text)).toMatchObject({
      logicalDomains: [{ id: 'core', subscopes: [{ id: 'all' }, { id: 'ui' }, { id: 'checks' }] }],
      total: 3,
    });
    expect(issue('display', { subscopeIds: ['all'], fullDomainReason: ' ' }).isError).toBe(true);
    expect(withStateDb(repo, db => db.getWorkOrder('display'))).toBeFalsy();
    expect(issue('display', { subscopeIds: ['ui', 'checks'] }).isError).toBe(false);
    expect(issue('display').isError).toBe(false);
    expect(issue('broad', { fullDomainReason: 'Cross-cutting migration' }).isError).toBe(false);
    const events = withStateDb(repo, db => db.listTaskEvents({ order: 'asc' })
      .filter(e => e.eventType === 'work_order_issued' || e.eventType === 'work_order_revised')
      .map(e => JSON.parse(e.detail!.split(' scope=')[1]!)));
    expect(events).toMatchObject([
      { subscopeIds: ['checks', 'ui'], trackedFiles: 2 },
      { preserved: true, trackedFiles: 2 },
      { fullDomainReason: 'Cross-cutting migration', trackedFiles: 3 },
    ]);
  });

  it('pages a large focused logical domain without gaps or fallback to full state', () => {
    const repo = makeOntologyRepo();
    const ids = Array.from({ length: 70 }, (_, i) => 'leaf-' + i);
    fs.appendFileSync(path.join(repo, 'docs/ontology/core.md'), [
      '## Subscopes', ...ids.map(id => '- ' + id + ' | Display totals for ' + id + ' | src/' + id + '/**'), '',
    ].join('\n'));
    const seen: string[] = [];
    let offset = 0;
    for (;;) {
      const res = callTool(repo, 1, 'coord_get_state', { domainId: 'core', offset });
      expect(res.isError).toBe(false);
      expect(res.text.length).toBeLessThan(6200);
      expect(res.text).not.toContain('src/');
      const page = JSON.parse(res.text);
      expect(page.logicalDomains).toHaveLength(1);
      expect(page.total).toBe(ids.length);
      seen.push(...page.logicalDomains[0].subscopes.map((s: { id: string }) => s.id));
      if (page.nextOffset === undefined) break;
      expect(page.nextOffset).toBeGreaterThan(offset);
      expect(page.nextOffset).toBe(seen.length);
      offset = page.nextOffset;
    }
    expect(offset).toBeGreaterThan(0);
    expect(seen).toEqual(ids);
    for (const args of [{ domainId: 'missing' }, { domainId: ' ' }, { offset: 1 },
      { domainId: 'core', section: 'tasks' }, { domainId: 'core', offset: -1 }, { domainId: 'core', offset: 70 }]) {
      expect(callTool(repo, 2, 'coord_get_state', args).isError).toBe(true);
    }
  });

  it.each([
    ['以下の順で発行しないでください。', ''],
    ['以下の順で発行する必要はありません。', ''],
    ['Do not issue tasks in the following order.', ''],
    ["Please don't issue tasks in the listed order.", ''],
    ['以下の順で発行してください。', '発行順の指定を解除します。\nID: right'],
    ['Issue tasks in the following order.', '以下の順で発行してください。\nID: right\nID: left'],
  ])('does not impose a negated or replaced order: %s %s', (intro, followup) => {
    const repo = makeOntologyRepo();
    const dir = path.join(repo, '.crucible-runtime', 'chat-sessions');
    fs.mkdirSync(dir, { recursive: true });
    const pair = '\nID: left\nTarget files:\nsrc/left.ts\n\nID: right\nTarget files:\nsrc/right.ts';
    const messages = [intro + pair, followup].filter(Boolean).map(markdown => ({ role: 'user', markdown }));
    fs.writeFileSync(path.join(dir, 's-order.json'), JSON.stringify({ id: 's-order', messages }));
    expect(chatTargetFiles(repo, 's-order', 'right', () => false)).toEqual(['src/right.ts']);
  });

  it.each(['', 'ID: right\nエラー処理も確認してください。', '発行順の指定を解除しないでください。\nID: right'])('preserves explicit issuance order after a failed call without serializing execution: %s', followup => {
    const repo = makeOntologyRepo();
    const sessionId = 's-ordered';
    const dir = path.join(repo, '.crucible-runtime', 'chat-sessions');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, sessionId + '.json'), JSON.stringify({ id: sessionId, messages: [
      { role: 'user', markdown: '以下の順で独立した2件を発行してください。\nID: left\n対象ファイル\nsrc/left.ts\n\nID: right\n対象ファイル\nsrc/right.ts' },
      ...(followup ? [{ role: 'user', markdown: followup }] : []),
    ] }));
    const issue = (id: string, domain = 'core') => handleMcpJsonRpcRequest(repo, {
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'coord_issue_task', arguments: {
        id, title: 'Details', purpose: 'Show details.', acceptanceCriteria: ['Show details.'], domainIds: [domain],
      } },
    }, { sessionId })?.result;
    expect(issue('left', 'unknown')).toMatchObject({ isError: true });
    const rejected = issue('right');
    expect(rejected).toMatchObject({ isError: true });
    expect(JSON.stringify(rejected)).toContain('left');
    expect(withStateDb(repo, db => db.getWorkOrder('right'))).toBeFalsy();
    for (const id of ['left', 'right']) expect(issue(id)).toMatchObject({ isError: false });
    expect(withStateDb(repo, db => db.getOrchestratorItemBySlug('right')?.dependsOn)).toEqual([]);
  });

  it('enforces per-task chat bindings at MCP issuance without leaking the file list', () => {
    const repo = makeOntologyRepo();
    const sessionId = 's-bound-files';
    const dir = path.join(repo, '.crucible-runtime', 'chat-sessions');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, sessionId + '.json'), JSON.stringify({ id: sessionId, messages: [
      { role: 'user', markdown: 'ID: left\n対象ファイル:\nsrc/left.ts' },
      { role: 'user', markdown: 'ID: right\n対象ファイル:\nsrc/right.ts' },
      { role: 'assistant', markdown: 'ID: left\n対象ファイル:\nsrc/right.ts' },
      { role: 'user', markdown: 'ID: right\nエラー処理も確認してください' },
      { role: 'user', markdown: 'ID: unknown' },
    ] }));
    const issue = (id: string) => handleMcpJsonRpcRequest(repo, {
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'coord_issue_task', arguments: {
        id, title: 'Details', purpose: 'Show details.', acceptanceCriteria: ['Show details.'], domainIds: ['core'],
      } },
    }, { sessionId })?.result;
    expect(issue('unknown')).toMatchObject({ isError: true });
    for (const id of ['left', 'right']) {
      const result = issue(id);
      expect(result).toMatchObject({ isError: false });
      expect(JSON.stringify(result)).not.toContain('src/');
      expect(withStateDb(repo, db => db.getOrchestratorItemBySlug(id)?.scopeGlobs)).toEqual(['src/' + id + '.ts']);
    }
  });

  it('exposes parallel coord_inspect & subscopeIds schemas without changing toolNames and encodes fan-out ordering rules', async () => {
    const repo = makeDir('crucible-rules-');
    const base = makeDir('crucible-rules-base-');
    const envRes = ensureOrchestratorIsolationEnv({
      repoRoot: repo,
      cliPath: path.join(repo, 'dist', 'cli.js'),
      baseDir: base,
      sessionId: 's-rules',
    });
    const rules = fs.readFileSync(envRes.rulesPath, 'utf8');
    expect(rules).toContain('coord_inspect({ questions: [...] })');
    expect(rules).toContain('coord_inspect({ inspectionIds: [...] })');
    expect(rules).toContain('coord_issue_task');
    expect(rules).toContain('subscopeIds');

    const { buildOrchestratorFreshSystemLines, buildOrchestratorResumedRoleReminder } = await import(
      '../../../vscode-extension/src/chat/consultation-prompt-policy.js'
    );
    const freshText = buildOrchestratorFreshSystemLines({ sessionId: 's-rules', titleLocked: true }).join('\n');
    expect(freshText).toContain('coord_inspect({ questions: [...] })');
    expect(freshText).toContain('coord_issue_task');
    const resumedText = buildOrchestratorResumedRoleReminder({ sessionId: 's-rules' });
    expect(resumedText).toContain('coord_inspect({ questions: [...] })');

    const inspectTool = ORCHESTRATOR_MCP_TOOLS.find((t) => t.name === 'coord_inspect')!;
    const inspectProps = (inspectTool.inputSchema as { properties: Record<string, { minimum?: number }> }).properties;
    expect(inspectProps['questions']).toBeDefined();
    expect(inspectProps['inspectionIds']).toBeDefined();
    expect(inspectProps['waitSeconds']?.minimum).toBe(0);

    const issueTool = ORCHESTRATOR_MCP_TOOLS.find((t) => t.name === 'coord_issue_task')!;
    const issueProps = (issueTool.inputSchema as { properties: Record<string, unknown> }).properties;
    expect(issueProps['subscopeIds']).toBeDefined();
  });

  it('registers coord_capture across contract, PreToolUse guard, sync rejection, cross-session guard, and async execution', async () => {
    const repo = makeDir('crucible-cap-mcp-');
    expect(ORCHESTRATOR_MCP_TOOL_NAMES).toContain('coord_capture');
    const allowDecision = evaluateOrchestratorPreToolUse(
      JSON.stringify({
        toolCall: {
          name: formatEagerMcpToolName(ORCHESTRATOR_REGISTERED_MCP_SERVER_ID, 'coord_capture'),
          args: { presetId: 'hero-shot' },
        },
      }),
    );
    expect(allowDecision.decision).toBe('allow');

    const syncRes = handleMcpJsonRpcRequest(repo, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'coord_capture', arguments: { presetId: 'hero-shot' } },
    });
    expect((syncRes?.result as { isError: boolean }).isError).toBe(true);

    const crossRes = await handleMcpJsonRpcRequestAsync(
      repo,
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'coord_capture', arguments: { presetId: 'hero-shot', sessionId: 's-other' } },
      },
      { sessionId: 's-pinned' },
    );
    expect((crossRes?.result as { isError: boolean }).isError).toBe(true);
    expect((crossRes?.result as { content: Array<{ text: string }> }).content[0]?.text).toContain('Cross-session');

    const okRes = await handleMcpJsonRpcRequestAsync(
      repo,
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'coord_capture', arguments: { presetId: 'hero-shot', question: 'Check framing.' } },
      },
      {
        sessionId: 's-pinned',
        captureFn: async (input) => ({
          logical: {
            inspectionId: 'cap_test_1',
            presetId: input.presetId,
            targetScope: 'session_worktree',
            worktreeId: 'chat-s-pinned',
            observedAt: '2026-12-26T00:00:00.000Z',
            status: 'PASSED',
            capturedArtifactCount: 1,
            capturedAttachments: [{ attachmentId: 'att_0123456789ab', mediaType: 'image/png', order: 0, sizeBytes: 16 }],
            logicalFindings: ['Captured 1 artifact.'],
            evidenceDeliveredToHuman: true,
            evidenceCount: 1,
          },
          evidence: {
            inspectionId: 'cap_test_1',
            sessionId: 's-pinned',
            worktreeId: 'chat-s-pinned',
            targetScope: 'session_worktree',
            question: input.question ?? '',
            observedAt: '2026-12-26T00:00:00.000Z',
            confidence: 'high',
            humanReportMarkdown: '# Captured',
            evidenceRefs: [],
            reportRelPath: '.crucible-runtime/inspections/cap_test_1.md',
          },
        }),
      },
    );
    expect((okRes?.result as { isError: boolean }).isError).toBe(false);
    const payload = JSON.parse((okRes?.result as { content: Array<{ text: string }> }).content[0]!.text) as {
      presetId: string;
      capturedAttachments: Array<{ attachmentId: string }>;
    };
    expect(payload.presetId).toBe('hero-shot');
    expect(payload.capturedAttachments[0]?.attachmentId).toBe('att_0123456789ab');

    const errRes = await handleMcpJsonRpcRequestAsync(
      repo,
      {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'coord_capture', arguments: { presetId: 'bad-preset' } },
      },
      {
        sessionId: 's-pinned',
        captureFn: async () => {
          throw new Error('Failed at C:\\Sandbox\\secret\\script.mjs:42');
        },
      },
    );
    expect((errRes?.result as { isError: boolean }).isError).toBe(true);
    expect((errRes?.result as { content: Array<{ text: string }> }).content[0]?.text).not.toContain('C:\\Sandbox');
  });
});

it.each(['mixed', 'external'] as const)('isolates %s research at permission, hook and RPC boundaries', async researchMode => {
  const repoRoot = makeOntologyRepo();
  const options = { sessionId: 'probe', researchMode };
  const env = ensureOrchestratorIsolationEnv({
    repoRoot, cliPath: path.join(repoRoot, 'dist', 'cli.js'), baseDir: makeDir('crucible-research-'), ...options,
  });
  const allowed = researchMode === 'mixed' ? ['coord_get_state', 'coord_inspect'] : [];
  expect([...env.mcpPermissionAllowRules].sort()).toEqual(
    allowed.map(name => formatOrchestratorMcpPermissionRule(ORCHESTRATOR_REGISTERED_MCP_SERVER_ID, name)));
  const listed = handleMcpJsonRpcRequest(repoRoot, { id: 1, method: 'tools/list' }, options);
  expect((listed?.result as { tools: { name: string }[] }).tools.map(t => t.name).sort()).toEqual(allowed);
  const request = (name: string, args = {}) => ({ id: 2, method: 'tools/call', params: { name, arguments: args } });
  for (const tool of ORCHESTRATOR_MCP_TOOL_NAMES) {
    const name = formatEagerMcpToolName(ORCHESTRATOR_REGISTERED_MCP_SERVER_ID, tool);
    expect(evaluateOrchestratorPreToolUse(JSON.stringify({ toolCall: { name } }), researchMode).decision)
      .toBe(allowed.includes(tool) ? 'allow' : 'deny');
    if (!allowed.includes(tool)) {
      expect(await handleMcpJsonRpcRequestAsync(repoRoot, request(tool), options)).toMatchObject({ result: { isError: true } });
    }
  }
  if (researchMode === 'mixed') {
    expect(await handleMcpJsonRpcRequestAsync(repoRoot, request('coord_inspect', { attachmentIds: ['x'] }), options))
      .toMatchObject({ error: { code: -32602 } });
    let restricted = false;
    await handleMcpJsonRpcRequestAsync(repoRoot, request('coord_inspect', { question: 'Check current implementation' }), {
      ...options, inspectFn: async input => { restricted = input.fileReadsOnly === true; throw Error('test stop'); },
    });
    expect(restricted).toBe(true);
  }
});
