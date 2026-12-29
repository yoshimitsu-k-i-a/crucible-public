import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { computePanelDisposition, resolveEffectiveTrialDisposition } from '../../../src/verification/blind/blind-decision.js';
import { parseAuditModelOutput, reverifyTrial, runBlindTrial } from '../../../src/verification/blind/blind-engine.js';
import { buildAuditBundle } from '../../../src/verification/review/bundle-builder.js';
import { DEFAULT_CONFIG } from '../../../src/config.js';
import { isCacheableEvalPayload } from '../../../src/verification/review/eval-cache.js';
import { runForgeTask } from '../../../src/execution/forge/forge.js';
import { readTaskStatus } from '../../../src/infrastructure/database/state-snapshot.js';
import { withStateDb } from '../../../src/infrastructure/database/state-db.js';
import {
  buildEvaluationBaselinePromptBlock, issueOrReviseWorkOrder, getOpenAlertsAndEscalationsForWorkOrder,
  evaluateIntegrationEligibility, requestHumanDecision, recordProductQualityAlert,
} from '../../../src/governance/protocol/protocol-ledger.js';
import { renderTrialMarkdown } from '../../../src/observability/telemetry/report-renderer.js';
import { invokeAgyRunner } from '../../../src/execution/runners/agy-runner.js';
import { invokeCodexRunner } from '../../../src/execution/runners/codex-runner.js';
import { AUDIT_JSON_SCHEMA } from '../../../src/execution/runners/process-runner.js';
import { registerSessionAttachment, resolveOwnedSessionAttachments, stageWorkOrderAttachmentsInWorktree } from '../../../src/intelligence/context/session-attachments.js';
import type { CrucibleConfig, RunnerRequest, SurgeonRequest } from '../../../src/types.js';
import { assertTrialAcceptableForMerge, writeTrialRecord, startWorktree, runGit } from '../../../src/execution/worktree/worktree.js';

const PNG_A = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x01]);
const PNG_B = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x02]);

const tempDirs: string[] = [];

function initGitRepo(): { repo: string; baseSha: string } {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'crucible-2axis-'));
  tempDirs.push(repo);
  const git = (args: string[]) => execFileSync('git', args, { cwd: repo, windowsHide: true, encoding: 'utf8' }).trim();
  git(['init', '-b', 'main']);
  git(['config', 'user.email', 'test@example.com']);
  git(['config', 'user.name', 'Test User']);
  fs.mkdirSync(path.join(repo, 'docs', 'ontology'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.writeFileSync(
    path.join(repo, 'docs', 'ontology', 'core.md'),
    '# Ontology: Core\n- **Status:** active\n- **AppliesTo:** src/**\n## Responsibility\nCore totals.\n## Public Contracts\n- `totals` | Authoritative totals.\n',
    'utf8',
  );
  fs.writeFileSync(path.join(repo, '.gitignore'), 'node_modules/\n.crucible-runtime/\n', 'utf8');
  fs.writeFileSync(path.join(repo, 'src', 'calc.ts'), 'export const calc = () => 1;\n', 'utf8');
  git(['add', '.']);
  git(['commit', '-m', 'init']);
  const baseSha = git(['rev-parse', 'HEAD']);
  return { repo, baseSha };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('2-axis Q evaluation schema and audit bundle integration', () => {
  it.each(['fixed', 'human hold', 'product hold', 'stale candidate'])(
    'reconciles a finding-count hold only after independent re-review (%s)', async scenario => {
      const { repo } = initGitRepo();
      const slug = 'calc-recheck';
      issueOrReviseWorkOrder(repo, {
        id: slug, title: 'Review calc', purpose: 'Calculate net totals.',
        acceptanceCriteria: ['Use net amounts.'], domainIds: ['core'],
      });
      const config: CrucibleConfig = {
        ...DEFAULT_CONFIG, verifyCommands: [], maxProductionLines: 0,
        evaluators: [{ id: 'antigravity', label: 'Eval', provider: 'agy', model: 'm', effort: 'low', required: true, quotaExempt: false }],
      };
      const { worktreePath } = await startWorktree({ repoRoot: repo, slug, config });
      const change = async (n: number) => {
        fs.writeFileSync(path.join(worktreePath, 'src/calc.ts'), 'export const calc = () => ' + n + ';\n');
        await runGit(worktreePath, ['commit', '-am', 'change ' + n]);
      };
      const review = (approve: boolean, duringReview?: () => Promise<void>) => runBlindTrial({
        repoRoot: repo, slug, config, mode: 'audit', noCache: true,
        runners: {
          agy: async () => {
            await duringReview?.();
            return { observedModel: 'm/low', parsedJson: {
              recommendation: approve ? 'APPROVE' : 'FIX', conceptualIntegrityScore: 8,
              summary: 'Checked totals', discardRationale: '', productAlerts: [],
              findings: approve ? [] : Array.from({ length: 5 }, (_, i) => ({
                id: 'F-' + i, severity: 4, category: 'correctness', filePath: 'src/calc.ts',
                summary: 'Incorrect total ' + i, action: 'Correct case ' + i,
              })),
            } };
          },
          codex: async () => { throw new Error('unused'); }, claude: async () => { throw new Error('unused'); },
        },
      });
      await change(2);
      const failed = await review(false);
      const alerts = () => getOpenAlertsAndEscalationsForWorkOrder(repo, slug).alerts;
      const [warning] = alerts();
      expect(warning?.headSha).toBe(failed.candidateCommitSha);
      if (scenario === 'fixed') {
        expect((await review(true)).canMerge).toBe(false);
        expect(readTaskStatus(repo, slug)?.note).toContain(warning!.id);
      }
      await change(3);
      if (scenario === 'human hold') requestHumanDecision(repo, {
        workOrderId: slug, reason: 'governance', summary: 'Human approval required', options: ['Approve', 'Revise'],
      });
      if (scenario === 'product hold') recordProductQualityAlert(repo, {
        workOrderId: slug, category: 'non-convergence',
        productImpactSummary: JSON.parse(warning!.payloadJson).productImpactSummary, contractGap: 'Manual alert',
      });
      const trial = await review(true, scenario === 'stale candidate' ? () => change(4) : undefined);
      const fixed = scenario === 'fixed';
      expect(trial.canMerge).toBe(fixed);
      expect(evaluateIntegrationEligibility(repo, { workOrderId: slug, candidateSha: trial.candidateCommitSha }).eligible).toBe(fixed);
      expect(alerts()).toHaveLength(fixed ? 0 : scenario === 'product hold' ? 2 : 1);
      expect(withStateDb(repo, db => db.getProtocolMessage(warning!.id)?.status)).toBe(fixed ? 'SUPERSEDED' : 'OPEN');
      if (fixed) {
        expect(withStateDb(repo, db => db.getOrchestratorItemBySlug(slug))).toMatchObject({
          stage: 'MERGE_QUEUED', blockedReason: null,
        });
      } else {
        expect(readTaskStatus(repo, slug)?.phase).toBe('REVIEW_ACTION_NEEDED');
        expect(() => assertTrialAcceptableForMerge(trial, config, slug, 'docs/trials')).toThrow(/blocked/);
      }
    }, 30000,
  );

  it('parses optional productAlerts in parseAuditModelOutput and enforces strict AUDIT_JSON_SCHEMA', () => {
    const props = AUDIT_JSON_SCHEMA['properties'] as Record<string, unknown>;
    expect(props['productAlerts']).toBeDefined();
    expect(AUDIT_JSON_SCHEMA['required'] as string[]).toContain('productAlerts');

    const legacy = parseAuditModelOutput({
      recommendation: 'APPROVE',
      conceptualIntegrityScore: 9,
      summary: 'Clean change.',
      discardRationale: '',
      findings: [],
    });
    expect(legacy.productAlerts).toBeUndefined();

    const withAlert = parseAuditModelOutput({
      recommendation: 'FIX',
      conceptualIntegrityScore: 6,
      summary: 'Requirement contradiction detected.',
      discardRationale: '',
      findings: [],
      productAlerts: [
        {
          id: 'PA-1',
          category: 'requirement-contradiction',
          affectedWorkOrders: ['wo-a', 'wo-b'],
          affectedDomains: ['core'],
          productImpactSummary: 'Conflicting gross vs net totals.',
          contractGap: 'Contract omits net vs gross semantics.',
          options: ['Use net', 'Expose both'],
        },
      ],
    });
    expect(withAlert.productAlerts).toHaveLength(1);
    expect(withAlert.productAlerts?.[0]?.category).toBe('requirement-contradiction');
  });

  it('injects independent EvaluationBaseline and 2-axis instructions into buildAuditBundle', async () => {
    const { repo, baseSha } = initGitRepo();
    const wo = issueOrReviseWorkOrder(repo, {
      id: 'totals-a',
      title: 'Totals A',
      purpose: 'Compute net totals.',
      acceptanceCriteria: ['Exclude refunds.'],
      domainIds: ['core'],
      publicContracts: ['totals'],
    });
    issueOrReviseWorkOrder(repo, {
      id: 'totals-b',
      title: 'Totals B',
      purpose: 'Display net totals consistently.',
      acceptanceCriteria: ['Match totals contract.'],
      domainIds: ['core'],
      publicContracts: ['totals'],
    });
    fs.writeFileSync(path.join(repo, 'src', 'calc.ts'), 'export const calc = () => 2;\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: repo, windowsHide: true });
    execFileSync('git', ['commit', '-m', 'change'], { cwd: repo, windowsHide: true });

    const baseline = buildEvaluationBaselinePromptBlock(repo, 'totals-a')!;
    const bundle = await buildAuditBundle({
      repoRoot: repo,
      worktreePath: repo,
      baseCommitSha: baseSha,
      specRelPath: wo.specPath,
      maxBundleBytes: 0,
      evaluationBaselineMarkdown: baseline.markdown,
    });
    expect(bundle.prompt).toContain('Canonical Evaluation Baseline');
    expect(bundle.prompt).toContain('2-Axis Evaluation Protocol');
    expect(bundle.prompt).toContain('totals-b');
    expect(bundle.prompt).toContain('Authoritative totals.');
  });

  it('delivers bound visual references to A (git-excluded) and Q, fails closed without stagingDir, reports unavailable Q honestly, and gates merge', async () => {
    const { repo } = initGitRepo();
    const imgA = path.join(repo, 'before.png');
    const imgB = path.join(repo, 'after.png');
    fs.writeFileSync(imgA, PNG_A);
    fs.writeFileSync(imgB, PNG_B);

    const attA = registerSessionAttachment(repo, { sessionId: 'sess-vis', filePath: imgA });
    const attB = registerSessionAttachment(repo, { sessionId: 'sess-vis', filePath: imgB });
    const wo = issueOrReviseWorkOrder(repo, {
      id: 'vis-conduit',
      title: 'Visual conduit test',
      purpose: 'Conform UI layout to visual references.',
      acceptanceCriteria: ['Matches attached before/after images.'],
      domainIds: ['core'],
      sessionId: 'sess-vis',
      attachmentIds: [attA.logicalRef.attachmentId, attB.logicalRef.attachmentId],
    });
    expect(execFileSync('git', ['check-ignore', wo.specPath], { cwd: repo, windowsHide: true, encoding: 'utf8' }).trim()).toBe(wo.specPath);

    // Runners must fail closed when visualAttachments are passed without stagingDir
    const dummyVis = [{
      attachmentId: attA.logicalRef.attachmentId,
      order: 1,
      mediaType: 'image/png',
      sizeBytes: PNG_A.byteLength,
      sha256: 'abc',
      stagedPath: imgA,
      stagedRelPath: '01-att.png',
    }];
    await expect(invokeAgyRunner({ model: 'm', effort: 'low', prompt: 'p', jsonSchema: {}, timeoutMs: 1000, visualAttachments: dummyVis })).rejects.toThrow(/stagingDir/i);
    await expect(invokeCodexRunner({ model: 'm', effort: 'low', prompt: 'p', jsonSchema: {}, timeoutMs: 1000, visualAttachments: dummyVis })).rejects.toThrow(/stagingDir/i);

    const agyCfg: CrucibleConfig = {
      ...DEFAULT_CONFIG,
      maxProductionLines: 0,
      verifyCommands: [],
      evaluators: [{
        id: 'antigravity',
        label: 'Agy Eval',
        provider: 'agy',
        model: 'm',
        effort: 'low',
        required: true,
        quotaExempt: false,
      }],
      defaultReviewMode: 'audit',
    };

    // 1. A (runForgeTask) receives staged git-excluded visualAttachments
    let capturedSurgeonReq: SurgeonRequest | undefined;
    const forgeRes = await runForgeTask({
      repoRoot: repo,
      slug: 'vis-conduit',
      config: agyCfg,
      runBlind: false,
      progressMode: 'quiet',
      surgeonFn: async (req) => {
        capturedSurgeonReq = req;
        expect(req.visualAttachments).toHaveLength(2);
        for (const v of req.visualAttachments!) {
          expect(fs.existsSync(v.stagedPath)).toBe(true);
        }
        const statusOut = execFileSync('git', ['status', '--porcelain'], {
          cwd: req.worktreePath,
          windowsHide: true,
          encoding: 'utf8',
        }).trim();
        expect(statusOut).not.toContain('work-order-attachments');
        fs.writeFileSync(path.join(req.worktreePath, 'src', 'calc.ts'), 'export const calc = () => 2;\n', 'utf8');
        return { summary: 'updated', filesTouched: ['src/calc.ts'], conversationId: null };
      },
    });
    expect(forgeRes.verification.passed).toBe(true);
    expect(capturedSurgeonReq?.prompt).toContain(attA.logicalRef.attachmentId);
    expect(capturedSurgeonReq?.prompt).toContain(attB.logicalRef.attachmentId);

    // 2. Q (runBlindTrial) receives staged images inside an isolated stagingDir
    const acceptOutput = {
      recommendation: 'APPROVE',
      conceptualIntegrityScore: 9,
      summary: 'Visuals match.',
      discardRationale: '',
      findings: [],
      productAlerts: [],
    };
    let capturedEvalReq: RunnerRequest | undefined;
    const trialOk = await runBlindTrial({
      repoRoot: repo,
      slug: 'vis-conduit',
      config: agyCfg,
      mode: 'audit',
      runners: {
        agy: async (req) => {
          capturedEvalReq = req;
          expect(req.visualAttachments).toHaveLength(2);
          expect(req.stagingDir).toBeTruthy();
          for (const v of req.visualAttachments!) {
            expect(fs.existsSync(v.stagedPath)).toBe(true);
          }
          return { observedModel: 'm/low', parsedJson: acceptOutput };
        },
        codex: async () => { throw new Error('unused'); },
        claude: async () => { throw new Error('unused'); },
      },
    });
    expect(capturedEvalReq?.prompt).toContain(attA.logicalRef.attachmentId);
    expect(trialOk.canMerge).toBe(true);
    expect(trialOk.visualEvaluationStatus).toBe('evaluated');
    expect(() => assertTrialAcceptableForMerge(trialOk, agyCfg, 'vis-conduit', 'docs/trials')).not.toThrow();

    // 3. Claude (non-image backend) reports UNAVAILABLE honestly and blocks merge
    const claudeCfg: CrucibleConfig = {
      ...agyCfg,
      evaluators: [{ ...agyCfg.evaluators[0]!, id: 'claude', provider: 'claude' }],
    };
    const trialUnavail = await runBlindTrial({
      repoRoot: repo,
      slug: 'vis-conduit',
      config: claudeCfg,
      mode: 'audit',
      noCache: true,
      runners: {
        agy: async () => { throw new Error('unused'); },
        codex: async () => { throw new Error('unused'); },
        claude: async () => { throw new Error('must not run without image support'); },
      },
    });
    expect(trialUnavail.canMerge).toBe(false);
    expect(trialUnavail.overallRecommendation).not.toBe('APPROVE');
    expect(trialUnavail.visualEvaluationStatus).toBe('unavailable');
    expect(trialUnavail.evaluatorResults[0]?.status).toBe('UNAVAILABLE');
    expect(renderTrialMarkdown(trialUnavail, claudeCfg.minBlockingSeverity)).toContain('VISUAL_EVALUATION_UNAVAILABLE');
    expect(() => assertTrialAcceptableForMerge(trialUnavail, claudeCfg, 'vis-conduit', 'docs/trials')).toThrow(/unavailable visual evaluation/i);

    const disp = resolveEffectiveTrialDisposition(trialUnavail, claudeCfg.minBlockingSeverity);
    expect(disp.unevaluableReasons).toContain('visual-evaluation-unavailable');
    expect(computePanelDisposition(true, trialUnavail.evaluatorResults, 4).canMerge).toBe(false);

    // 4. Blackbox-only mode with bound visuals reports unavailable
    fs.writeFileSync(
      path.join(forgeRes.worktreePath, 'package.json'),
      JSON.stringify({ name: 'vis-tmp', devDependencies: { vitest: '^2.1.8' } }),
      'utf8',
    );
    execFileSync('git', ['add', 'package.json'], { cwd: forgeRes.worktreePath, windowsHide: true });
    execFileSync('git', ['commit', '-m', 'add vitest dep for blackbox mode'], { cwd: forgeRes.worktreePath, windowsHide: true });
    const bbOnly = await runBlindTrial({
      repoRoot: repo,
      slug: 'vis-conduit',
      config: agyCfg,
      mode: 'blackbox',
      noCache: true,
      preVerified: forgeRes.verification,
      runners: {
        agy: async () => ({
          observedModel: 'm/low',
          parsedJson: { targetedRisks: ['basic'], testFileContent: "import { expect, it } from 'vitest'; it('ok', () => expect(1).toBe(1));" },
        }),
        codex: async () => { throw new Error('unused'); },
        claude: async () => { throw new Error('unused'); },
      },
    });
    expect(bbOnly.canMerge).toBe(false);
    expect(bbOnly.visualEvaluationStatus).toBe('unavailable');
    expect(bbOnly.visualEvaluationReason).toMatch(/blackbox-only/i);

    // 5. Post-merge reverify separates unavailable/stale visual state from real L4 defects
    const twoEvalCfg: CrucibleConfig = {
      ...agyCfg,
      evaluators: [
        { ...agyCfg.evaluators[0]!, id: 'eval-a', provider: 'agy' },
        { ...agyCfg.evaluators[0]!, id: 'eval-b', provider: 'codex' },
      ],
    };
    const v2Ok = await runBlindTrial({
      repoRoot: repo,
      slug: 'vis-conduit',
      config: twoEvalCfg,
      mode: 'audit',
      noCache: true,
      runners: {
        agy: async () => ({ observedModel: 'm/low', parsedJson: acceptOutput }),
        codex: async () => ({ observedModel: 'm/low', parsedJson: acceptOutput }),
        claude: async () => { throw new Error('unused'); },
      },
    });
    expect(v2Ok.canMerge).toBe(true);
    expect(isCacheableEvalPayload(v2Ok)).toBe(true);

    const mergedSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, windowsHide: true, encoding: 'utf8' }).trim();
    const postMergeBase = { ...v2Ok, mergedCommitSha: mergedSha };
    writeTrialRecord(repo, postMergeBase, twoEvalCfg.minBlockingSeverity, twoEvalCfg);
    const unavailReverifyCfg: CrucibleConfig = {
      ...twoEvalCfg,
      evaluators: [
        twoEvalCfg.evaluators[0]!,
        { ...twoEvalCfg.evaluators[1]!, provider: 'claude' },
      ],
    };
    const revUnavailPostMerge = await reverifyTrial({
      repoRoot: repo,
      slug: 'vis-conduit',
      config: unavailReverifyCfg,
      evaluatorIds: ['eval-b'],
      runners: {
        agy: async () => { throw new Error('eval-a should not run'); },
        codex: async () => { throw new Error('unused'); },
        claude: async () => { throw new Error('must not run without image support'); },
      },
    });
    expect(revUnavailPostMerge.visualEvaluationStatus).toBe('unavailable');
    expect(revUnavailPostMerge.canMerge).toBe(false);
    expect(revUnavailPostMerge.postMergeRegression).toBe(false);

    writeTrialRecord(repo, postMergeBase, twoEvalCfg.minBlockingSeverity, twoEvalCfg);
    const revRealDefectPostMerge = await reverifyTrial({
      repoRoot: repo,
      slug: 'vis-conduit',
      config: twoEvalCfg,
      evaluatorIds: ['eval-b'],
      runners: {
        agy: async () => { throw new Error('eval-a should not run'); },
        codex: async () => ({
          observedModel: 'm/low',
          parsedJson: {
            recommendation: 'FIX',
            conceptualIntegrityScore: 5,
            summary: 'Real regression.',
            discardRationale: '',
            findings: [{ id: 'F-POST', severity: 4, category: 'correctness', filePath: 'src/calc.ts', summary: 'Broken', action: 'Fix' }],
            productAlerts: [],
          },
        }),
        claude: async () => { throw new Error('unused'); },
      },
    });
    expect(revRealDefectPostMerge.canMerge).toBe(false);
    expect(revRealDefectPostMerge.postMergeRegression).toBe(true);

    // 6. Staging excludes attachment directories even without .gitignore
    const bareRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'crucible-no-ignore-'));
    tempDirs.push(bareRepo);
    const gitBare = (args: string[]) => execFileSync('git', args, { cwd: bareRepo, windowsHide: true, encoding: 'utf8' }).trim();
    gitBare(['init', '-b', 'main']);
    gitBare(['config', 'user.email', 't@e.com']);
    gitBare(['config', 'user.name', 'T']);
    fs.writeFileSync(path.join(bareRepo, 'file.txt'), 'ok\n', 'utf8');
    gitBare(['add', '.']);
    gitBare(['commit', '-m', 'init']);
    const bareImg = path.join(bareRepo, 'ref.png');
    fs.writeFileSync(bareImg, PNG_A);
    const bareAtt = registerSessionAttachment(bareRepo, { sessionId: 'sess-bare', filePath: bareImg });
    const bareResolved = resolveOwnedSessionAttachments(bareRepo, { sessionId: 'sess-bare', attachmentIds: [bareAtt.logicalRef.attachmentId] });
    await stageWorkOrderAttachmentsInWorktree(bareRepo, 'bare-wo', 1, bareResolved);
    const porcelainLines = gitBare(['status', '--porcelain', '-uall']).split(/\r?\n/).filter(Boolean);
    expect(porcelainLines.filter((l) => l.includes('attachments/'))).toEqual([]);
  });
});
