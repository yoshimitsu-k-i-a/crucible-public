import * as path from 'node:path';
import type { DoctorDiagnosticsSnapshot } from '../observability/health/dashboard-health.js';
import type { BinaryResolution, CrucibleConfig, ModelSpecConfig } from '../types.js';
import { formatDurationCompact } from '../observability/cost/usage-cost.js';

const ANSI_PATTERN = /\x1b\[[0-9;]*[a-zA-Z]/g;

export interface DoctorMarkdownParams {
  nodeVersion: string;
  repoRoot: string;
  config: CrucibleConfig;
  productionLoc: { lines: number; files: number; maxProductionLines: number; exceeded: boolean };
  binaries: readonly BinaryResolution[];
  auth: { codex: string | null; claude: string | null };
  diagnostics: DoctorDiagnosticsSnapshot | null;
}

const stripAnsi = (raw: string): string => raw.replace(ANSI_PATTERN, '');
const safeText = (raw: unknown, fallback = '-'): string => {
  if (raw === null || raw === undefined || (typeof raw === 'number' && !Number.isFinite(raw))) return fallback;
  const cleaned = stripAnsi(String(raw)).replace(/\s+/g, ' ').trim();
  return cleaned.length > 0 ? cleaned : fallback;
};
const safeNum = (raw: unknown, digits = 0): string =>
  typeof raw === 'number' && Number.isFinite(raw) ? (digits > 0 ? raw.toFixed(digits) : String(Math.round(raw))) : '0';
const escMd = (raw: unknown, maxLen = 140): string => {
  const s = safeText(raw).replace(/\|/g, '\\|');
  return s.length > maxLen ? `${s.slice(0, Math.max(0, maxLen - 1))}…` : s;
};
const fmtModelSpec = (s: ModelSpecConfig): string =>
  `${s.provider !== 'agy' ? `${s.provider}:` : ''}${s.effort === 'default' ? s.model : `${s.model}/${s.effort}`}`;

/** Renders clean Markdown diagnostics (zero ANSI, zero undefined/NaN) for `crucible diagnose --md`. */
export function renderDoctorMarkdown(params: DoctorMarkdownParams): string {
  const { config, productionLoc, binaries, auth, diagnostics } = params;
  const locText = config.maxProductionLines > 0
    ? `${safeNum(productionLoc.lines)} / ${safeNum(productionLoc.maxProductionLines)} LOC (${productionLoc.exceeded ? 'EXCEEDED' : 'OK'})`
    : `${safeNum(productionLoc.lines)} LOC across ${safeNum(productionLoc.files)} file(s) (cap disabled)`;
  const mParts = config.models ? [
    config.models.quick && `triage=${fmtModelSpec(config.models.quick)}`,
    config.models.chat && `consultation=${fmtModelSpec(config.models.chat)}`,
    config.models.ask && `consult=${fmtModelSpec(config.models.ask)}`,
    config.models.moderator && `moderator=${fmtModelSpec(config.models.moderator)}`,
  ].filter(Boolean) : [];
  const lines: string[] = [
    `# Crucible Doctor (${diagnostics ? safeText(diagnostics.health.overallStatus, 'ok').toUpperCase() : 'UNKNOWN'})`, '',
    '| Key | Value |', '| :--- | :--- |',
    `| Node | \`${safeText(params.nodeVersion)}\` |`,
    `| Root | \`${escMd(params.repoRoot, 160)}\` |`,
    `| Production LOC | ${locText} |`,
    `| Surgeon | \`${safeText(config.worker.provider)}\` (\`${fmtModelSpec({ provider: config.worker.provider, model: config.worker.model, effort: config.worker.effort })}\`) |`,
    ...(mParts.length > 0 ? [`| Models | ${escMd(mParts.join(' | '), 180)} |`] : []),
    '', '## Binaries & Auth', '', '| Component | Status | Detail |', '| :--- | :--- | :--- |',
    ...binaries.map((b) => `| CLI \`${safeText(b.provider)}\` | ${b.executablePath ? 'OK' : 'MISSING'} | \`${escMd(b.executablePath ?? 'not found', 120)}\` (${safeText(b.source)}) |`),
    `| Auth \`codex\` | ${auth.codex ? 'OK' : 'MISSING'} | \`${escMd(auth.codex ?? 'missing', 120)}\` |`,
    `| Auth \`claude\` | ${auth.claude ? 'OK' : 'MISSING'} | \`${escMd(auth.claude ?? 'missing', 120)}\` |`,
  ];
  if (diagnostics) {
    const h = diagnostics.health, tb = h.ambient.topBottleneck, cs = diagnostics.costSplit, th = diagnostics.testQuality;
    lines.push(
      '', '## Operational Health', '', '| Metric | Value |', '| :--- | :--- |',
      `| Overall Status | **${safeText(h.overallStatus).toUpperCase()}** (${safeNum(h.findings.length)} finding(s)) |`,
      `| Action Needed | ${safeNum(h.ambient.actionNeededCount)} |`,
      `| Top Bottleneck | [${safeText(tb.severity)}] ${escMd(tb.label)} — ${escMd(tb.detail)} |`,
      `| State DB | ${h.runtimeHygiene.hasStateDb ? `present (${safeNum(h.runtimeHygiene.stateDbSizeBytes ?? 0)} bytes)` : 'missing'} |`,
      `| Worktrees | active=${safeNum(h.runtimeHygiene.worktrees.activeCount)}, orphan=${safeNum(h.runtimeHygiene.worktrees.orphanCount)}, retained=${safeNum(h.runtimeHygiene.worktrees.retainedCount)} |`,
      `| Harness Active | ${escMd(diagnostics.harness.activeLayers.join(', ') || 'none')} |`,
      `| Cost Split | EXEC ¥${safeNum(cs.execJpy)} (${safeNum(cs.execSharePct, 1)}%) / CONSULT ¥${safeNum(cs.consultJpy)} (${safeNum(cs.consultSharePct, 1)}%) |`,
      `| Test Hygiene (Advisory) | ${safeNum(th.testLines)}/${safeNum(th.productionLines)} LOC (${safeNum(th.testToProdRatio, 2)}x, ${safeNum(th.testFiles)} files); oversized=${safeNum(th.oversizedTestFiles.length)}; mirrors=${safeNum(th.totalMirrorFindings)} [${safeText(th.mode)}] |`,
    );
    if (diagnostics.testProfile) {
      const tp = diagnostics.testProfile;
      const top3 = tp.topSlowFiles.slice(0, 3).map((f) => `${path.posix.basename(f.file.replace(/\\/g, '/'))}:${formatDurationCompact(f.durationMs)}`).join(', ');
      lines.push(`| Test Profile | ${safeText(tp.mode)}, wall ${formatDurationCompact(tp.wallDurationMs)}, ${safeNum(tp.selectedFileCount)}/${safeNum(tp.totalFileCount)} files (top: ${escMd(top3 || 'none')}) |`);
    }
    lines.push('', '## Findings', '', ...(h.findings.length === 0
      ? ['- No active findings. All systems healthy.']
      : ['| Severity | Category | Title | Detail | Command |', '| :--- | :--- | :--- | :--- | :--- |',
        ...h.findings.map((f) => `| ${safeText(f.severity).toUpperCase()} | ${safeText(f.category)} | ${escMd(f.title, 80)} | ${escMd(f.detail, 120)} | ${f.recommendedCommand ? `\`${escMd(f.recommendedCommand, 60)}\`` : '-'} |`)]));
  }
  return `${lines.join('\n')}\n`;
}
