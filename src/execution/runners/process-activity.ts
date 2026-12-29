import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { SoftTimeoutContext, SoftTimeoutDecision } from '../../types.js';

const execFileAsync = promisify(execFile);

export const MIN_ACTIVITY_PROBE_TIMEOUT_MS = 10_000;
const DEFAULT_SAMPLE_TIMEOUT_MS = 3_000;
const DEFAULT_DELTA_WAIT_MS = 1_000;
const CPU_ACTIVE_DELTA_MS = 10;
const CPU_IMMEDIATE_ACTIVE_DELTA_MS = 20;
const MAX_ACTIVE_PROCESS_NAMES = 10;

export interface ProcessTreeActivitySnapshot {
  rootAlive: boolean;
  processCount: number;
  totalCpuMs: number | null;
  activeProcessNames: string[];
  observedAtMs: number;
}

interface RawTreeEntry {
  pid: number;
  ppid: number;
  name: string;
  cpuMs: number | null;
}

function collectProcessTree(entries: readonly RawTreeEntry[], rootPid: number, observedAtMs: number): ProcessTreeActivitySnapshot {
  const byPid = new Map<number, RawTreeEntry>();
  const childrenByPpid = new Map<number, number[]>();
  for (const entry of entries) {
    byPid.set(entry.pid, entry);
    const list = childrenByPpid.get(entry.ppid);
    if (list) list.push(entry.pid);
    else childrenByPpid.set(entry.ppid, [entry.pid]);
  }

  const rootAlive = byPid.has(rootPid);
  if (!rootAlive) {
    return {
      rootAlive: false,
      processCount: 0,
      totalCpuMs: 0,
      activeProcessNames: [],
      observedAtMs,
    };
  }

  const visited = new Set<number>();
  const queue: number[] = [rootPid];
  let totalCpuMs = 0;
  let hasCpu = false;
  const names = new Set<string>();

  while (queue.length > 0) {
    const pid = queue.shift()!;
    if (visited.has(pid)) continue;
    visited.add(pid);
    const entry = byPid.get(pid);
    if (entry) {
      if (entry.cpuMs !== null && Number.isFinite(entry.cpuMs)) {
        totalCpuMs += entry.cpuMs;
        hasCpu = true;
      }
      if (entry.name && names.size < MAX_ACTIVE_PROCESS_NAMES) {
        names.add(entry.name);
      }
    }
    const children = childrenByPpid.get(pid);
    if (children) {
      for (const childPid of children) {
        if (!visited.has(childPid)) queue.push(childPid);
      }
    }
  }

  return {
    rootAlive: true,
    processCount: visited.size,
    totalCpuMs: hasCpu ? Math.round(totalCpuMs * 100) / 100 : null,
    activeProcessNames: [...names],
    observedAtMs,
  };
}

/** Parses single-line JSON emitted by the Windows PowerShell `Win32_Process` tree sampler. */
export function parseWindowsProcessTreeJson(raw: string, observedAtMs = Date.now()): ProcessTreeActivitySnapshot | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const rec = parsed as Record<string, unknown>;
  if (typeof rec['rootAlive'] !== 'boolean') return null;
  const processCount = typeof rec['processCount'] === 'number' && Number.isFinite(rec['processCount']) && rec['processCount'] >= 0
    ? Math.floor(rec['processCount'])
    : 0;
  const rawCpu = rec['totalCpuMs'];
  const totalCpuMs = typeof rawCpu === 'number' && Number.isFinite(rawCpu) && rawCpu >= 0
    ? Math.round(rawCpu * 100) / 100
    : null;
  const activeProcessNames = Array.isArray(rec['names'])
    ? rec['names'].filter((n): n is string => typeof n === 'string' && n.trim().length > 0).map((n) => n.trim()).slice(0, MAX_ACTIVE_PROCESS_NAMES)
    : [];
  return {
    rootAlive: rec['rootAlive'],
    processCount,
    totalCpuMs,
    activeProcessNames,
    observedAtMs,
  };
}

/** Parses POSIX `ps -eo pid=,ppid=,cputime=,comm=` `[[DD-]HH:]MM:SS` duration into milliseconds. */
function parsePosixCpuTimeMs(raw: string): number | null {
  const s = raw.trim();
  if (!s) return null;
  const match = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+(?:\.\d+)?)$/.exec(s);
  if (!match) return null;
  const days = match[1] ? Number(match[1]) : 0;
  const hours = match[2] ? Number(match[2]) : 0;
  const minutes = Number(match[3]);
  const seconds = Number(match[4]);
  if (![days, hours, minutes, seconds].every((n) => Number.isFinite(n) && n >= 0)) return null;
  return (((days * 24 + hours) * 60 + minutes) * 60 + seconds) * 1000;
}

/** Parses POSIX `ps -eo pid=,ppid=,cputime=,comm=` output for `rootPid` and its descendants. */
export function parsePosixPsOutput(raw: string, rootPid: number, observedAtMs = Date.now()): ProcessTreeActivitySnapshot | null {
  if (!Number.isInteger(rootPid) || rootPid <= 0) return null;
  const entries: RawTreeEntry[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const match = /^(\d+)\s+(\d+)\s+(\S+)\s+(.+)$/.exec(trimmed);
    if (!match) continue;
    const pid = Number(match[1]);
    const ppid = Number(match[2]);
    if (!Number.isInteger(pid) || !Number.isInteger(ppid)) continue;
    entries.push({
      pid,
      ppid,
      cpuMs: parsePosixCpuTimeMs(match[3]!),
      name: match[4]!.trim(),
    });
  }
  if (entries.length === 0) return null;
  return collectProcessTree(entries, rootPid, observedAtMs);
}

/** Samples OS-level liveness and cumulative CPU time for `rootPid` and its descendants (fail-safe returns `null`). */
export async function sampleProcessTreeActivity(
  rootPid: number,
  opts: { platform?: NodeJS.Platform; timeoutMs?: number } = {},
): Promise<ProcessTreeActivitySnapshot | null> {
  if (!Number.isInteger(rootPid) || rootPid <= 0) return null;
  const platform = opts.platform ?? process.platform;
  const timeoutMs = typeof opts.timeoutMs === 'number' && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
    ? opts.timeoutMs
    : DEFAULT_SAMPLE_TIMEOUT_MS;
  try {
    if (platform === 'win32') {
      const script = [
        `$rootPid = ${rootPid};`,
        '$procs = @(Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,UserModeTime,KernelModeTime);',
        '$byPid = @{}; $children = @{};',
        'foreach ($p in $procs) {',
        '  $pidInt = [int]$p.ProcessId; $ppidInt = [int]$p.ParentProcessId;',
        '  $byPid[$pidInt] = $p;',
        '  if (-not $children.ContainsKey($ppidInt)) { $children[$ppidInt] = New-Object System.Collections.Generic.List[int] }',
        '  $children[$ppidInt].Add($pidInt);',
        '}',
        'if (-not $byPid.ContainsKey($rootPid)) {',
        '  [pscustomobject]@{ rootAlive = $false; processCount = 0; totalCpuMs = 0; names = @() } | ConvertTo-Json -Compress;',
        '  exit 0;',
        '}',
        '$visited = New-Object "System.Collections.Generic.HashSet[int]";',
        '$queue = New-Object "System.Collections.Generic.Queue[int]";',
        '$queue.Enqueue($rootPid);',
        '[double]$cpuTicks = 0; $hasCpu = $false;',
        '$names = New-Object "System.Collections.Generic.HashSet[string]";',
        'while ($queue.Count -gt 0) {',
        '  $cur = $queue.Dequeue();',
        '  if (-not $visited.Add($cur)) { continue }',
        '  $entry = $byPid[$cur];',
        '  if ($null -ne $entry) {',
        '    if ($null -ne $entry.UserModeTime -or $null -ne $entry.KernelModeTime) {',
        '      $cpuTicks += [double]($entry.UserModeTime) + [double]($entry.KernelModeTime);',
        '      $hasCpu = $true;',
        '    }',
        '    if ($entry.Name -and $names.Count -lt 10) { [void]$names.Add([string]$entry.Name) }',
        '  }',
        '  if ($children.ContainsKey($cur)) {',
        '    foreach ($c in $children[$cur]) { if (-not $visited.Contains($c)) { $queue.Enqueue($c) } }',
        '  }',
        '}',
        '$cpuMs = if ($hasCpu) { [math]::Round($cpuTicks / 10000.0, 2) } else { $null };',
        '[pscustomobject]@{ rootAlive = $true; processCount = $visited.Count; totalCpuMs = $cpuMs; names = @($names) } | ConvertTo-Json -Compress;',
      ].join(' ');
      const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
        windowsHide: true,
        timeout: timeoutMs,
        maxBuffer: 1024 * 1024,
      });
      return parseWindowsProcessTreeJson(stdout);
    }
    const { stdout } = await execFileAsync('ps', ['-eo', 'pid=,ppid=,cputime=,comm='], {
      windowsHide: true,
      timeout: timeoutMs,
      maxBuffer: 1024 * 1024,
    });
    return parsePosixPsOutput(stdout, rootPid);
  } catch {
    return null;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

/** Measures whether `rootPid` or its descendants consumed CPU between samples (or since `prevCpuMs`). */
export async function measureProcessTreeCpuDelta(
  rootPid: number,
  opts: {
    sampleFn?: typeof sampleProcessTreeActivity;
    deltaWaitMs?: number;
    prevCpuMs?: number | null;
  } = {},
): Promise<{ snapshot: ProcessTreeActivitySnapshot | null; deltaCpuMs: number | null; active: boolean }> {
  const sampleFn = opts.sampleFn ?? sampleProcessTreeActivity;
  const s1 = await sampleFn(rootPid);
  if (!s1) return { snapshot: null, deltaCpuMs: null, active: false };
  if (!s1.rootAlive) return { snapshot: s1, deltaCpuMs: 0, active: false };

  if (
    opts.prevCpuMs !== undefined &&
    opts.prevCpuMs !== null &&
    s1.totalCpuMs !== null &&
    s1.totalCpuMs - opts.prevCpuMs >= CPU_IMMEDIATE_ACTIVE_DELTA_MS
  ) {
    return {
      snapshot: s1,
      deltaCpuMs: Math.round((s1.totalCpuMs - opts.prevCpuMs) * 100) / 100,
      active: true,
    };
  }

  const rawWait = opts.deltaWaitMs ?? DEFAULT_DELTA_WAIT_MS;
  const deltaWaitMs = Number.isFinite(rawWait) ? Math.max(0, rawWait) : DEFAULT_DELTA_WAIT_MS;
  if (deltaWaitMs === 0) {
    return { snapshot: s1, deltaCpuMs: 0, active: false };
  }

  await sleep(deltaWaitMs);
  const s2 = await sampleFn(rootPid);
  if (!s2) return { snapshot: s1, deltaCpuMs: null, active: false };
  if (!s2.rootAlive) return { snapshot: s2, deltaCpuMs: 0, active: false };

  const deltaCpuMs = s1.totalCpuMs !== null && s2.totalCpuMs !== null
    ? Math.max(0, Math.round((s2.totalCpuMs - s1.totalCpuMs) * 100) / 100)
    : null;
  const active = deltaCpuMs !== null && deltaCpuMs >= CPU_ACTIVE_DELTA_MS;
  return { snapshot: s2, deltaCpuMs, active };
}

export interface ProcessActivityTimeoutProbeParams {
  label: string;
  softTimeoutMs: number;
  extensionMs?: number;
  hardTimeoutMs?: number;
  maxExtensions?: number;
  silenceThresholdMs?: number;
  deltaWaitMs?: number;
  sampleActivity?: typeof sampleProcessTreeActivity;
}

/**
 * Creates a generic `onSoftTimeout` probe that extends silent subprocesses only when
 * observable stdout/stderr output or OS process-tree CPU progress proves active work.
 */
export function createProcessActivityTimeoutProbe(
  params: ProcessActivityTimeoutProbeParams,
): (ctx: SoftTimeoutContext) => Promise<SoftTimeoutDecision> {
  const extendMs = params.extensionMs ?? Math.min(params.softTimeoutMs, 120_000);
  const maxExtensions = params.maxExtensions ?? 0;
  const sampleActivity = params.sampleActivity ?? sampleProcessTreeActivity;
  let lastTotalCpuMs: number | null = null;
  let consecutiveZeroCpuProbes = 0;

  return async (ctx: SoftTimeoutContext): Promise<SoftTimeoutDecision> => {
    if (maxExtensions > 0 && ctx.extensionCount >= maxExtensions) {
      return {
        action: 'stop',
        reason: `extension limit reached (${ctx.extensionCount}/${maxExtensions})`,
      };
    }

    if (ctx.lastOutputAgeMs !== undefined && ctx.lastOutputAgeMs < ctx.softTimeoutMs) {
      consecutiveZeroCpuProbes = 0;
      return {
        action: 'extend',
        extendMs,
        reason: `${params.label}: recent stdout/stderr output (${ctx.lastOutputAgeMs}ms ago)`,
      };
    }

    if (ctx.pid !== undefined && ctx.pid > 0) {
      const measured = await measureProcessTreeCpuDelta(ctx.pid, {
        sampleFn: sampleActivity,
        ...(params.deltaWaitMs !== undefined ? { deltaWaitMs: params.deltaWaitMs } : {}),
        prevCpuMs: lastTotalCpuMs,
      });
      if (measured.snapshot?.totalCpuMs !== null && measured.snapshot?.totalCpuMs !== undefined) {
        lastTotalCpuMs = measured.snapshot.totalCpuMs;
      }
      if (measured.snapshot && !measured.snapshot.rootAlive) {
        return {
          action: 'stop',
          reason: `${params.label}: process pid=${ctx.pid} is no longer alive`,
        };
      }
      if (measured.active && measured.snapshot) {
        consecutiveZeroCpuProbes = 0;
        const names = measured.snapshot.activeProcessNames.slice(0, 4).join(',');
        return {
          action: 'extend',
          extendMs,
          reason: `${params.label}: process tree active (procs=${measured.snapshot.processCount}, cpuDelta=${measured.deltaCpuMs ?? 0}ms, names=[${names}])`,
        };
      }
      consecutiveZeroCpuProbes += 1;
      const silenceMs = ctx.lastOutputAgeMs ?? ctx.elapsedMs;
      const detail = measured.snapshot
        ? `zero CPU progress (procs=${measured.snapshot.processCount}, cpuDelta=${measured.deltaCpuMs ?? 0}ms, zeroProbes=${consecutiveZeroCpuProbes})`
        : 'process activity unavailable';
      return {
        action: 'stop',
        reason: `${params.label}: stalled with no output for ${silenceMs}ms and ${detail}`,
      };
    }

    return {
      action: 'stop',
      reason: `${params.label}: no output for ${ctx.lastOutputAgeMs ?? ctx.elapsedMs}ms and no PID for OS liveness probe`,
    };
  };
}
