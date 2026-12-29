import { spawn } from 'node:child_process';
import { extractPlainTextPreview } from './chat-store.js';

export type ChatNotifyMode = 'always' | 'background' | 'off';

export interface ChatNotificationPayload {
  sessionId: string;
  sessionTitle: string;
  status: 'done' | 'error';
  body: string;
}

export interface DesktopNotificationDeps {
  platform?: NodeJS.Platform | undefined;
  spawnFn?: typeof spawn | undefined;
  fallbackInfoFn?: ((message: string) => void) | undefined;
  timeoutMs?: number | undefined;
  appId?: string | undefined;
  appName?: string | undefined;
}

export const DEFAULT_WINDOWS_TOAST_APP_ID =
  '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe';
export const VSCODE_WINDOWS_TOAST_APP_ID = 'Microsoft.VisualStudioCode';
export const DEFAULT_NOTIFICATION_TIMEOUT_MS = 8000;

const ANSI_CSI_RE = /\u001B\[[0-9;?]*[ -/]*[@-~]/g;
const DISALLOWED_XML_CONTROL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\uFFFE\uFFFF]/g;
const ALL_CONTROL_RE = /[\u0000-\u001F\u007F\uFFFE\uFFFF]/g;
const UNSAFE_CANDIDATE_APP_ID_RE = /[!/*?[\]$`";|]/;

function truncateCodePoints(text: string, maxChars: number): string {
  if (!Number.isFinite(maxChars) || maxChars <= 0) return '';
  const pts = Array.from(text);
  if (pts.length <= maxChars) return text;
  if (maxChars === 1) return '…';
  return `${pts.slice(0, maxChars - 1).join('').trimEnd()}…`;
}

function sanitizeSingleLine(text: string): string {
  return text
    .replace(ANSI_CSI_RE, '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(ALL_CONTROL_RE, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function escapePowerShellSingleQuoted(value: string): string {
  return value.replace(ALL_CONTROL_RE, '').replace(/'/g, "''");
}

function sanitizeToastAppInput(value: string | undefined): string {
  return value ? value.replace(ALL_CONTROL_RE, '').trim() : '';
}

function filterCandidateAppIds(rawCandidates: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of rawCandidates) {
    const cleaned = sanitizeToastAppInput(raw);
    if (!cleaned || cleaned.includes('..') || UNSAFE_CANDIDATE_APP_ID_RE.test(cleaned) || seen.has(cleaned)) {
      continue;
    }
    seen.add(cleaned);
    out.push(cleaned);
  }
  return out;
}

/** Resolves an explicit AUMID override or ordered host-editor Windows AUMID candidates from `vscode.env.appName`. */
export function resolveWindowsToastAppIdCandidates(params?: {
  appName?: string | undefined;
  explicitAppId?: string | undefined;
}): { explicit?: string | undefined; candidates: string[] } {
  const explicit = sanitizeToastAppInput(params?.explicitAppId);
  if (explicit) {
    return { explicit, candidates: [] };
  }
  const appName = sanitizeToastAppInput(params?.appName).toLowerCase();
  let mapped: string[];
  if (appName.includes('insiders') && appName.includes('code')) {
    mapped = ['Microsoft.VisualStudioCodeInsiders', VSCODE_WINDOWS_TOAST_APP_ID];
  } else if (appName.includes('exploration') && appName.includes('code')) {
    mapped = ['Microsoft.VisualStudioCodeExploration', VSCODE_WINDOWS_TOAST_APP_ID];
  } else if (appName.includes('visual studio code')) {
    mapped = [VSCODE_WINDOWS_TOAST_APP_ID];
  } else if (appName.includes('vscodium')) {
    mapped = ['VSCodium'];
  } else if (appName.includes('antigravity')) {
    mapped = ['Google.Antigravity', 'Google.AntigravityIDE'];
  } else if (appName.includes('cursor')) {
    mapped = ['todesktop.230313mzl4w4u92'];
  } else {
    mapped = [VSCODE_WINDOWS_TOAST_APP_ID];
  }
  return { candidates: filterCandidateAppIds(mapped) };
}

/** Normalizes user configuration for `crucible.chatNotifyMode`, defaulting to `'always'`. */
export function normalizeChatNotifyMode(raw: unknown): ChatNotifyMode {
  if (typeof raw === 'string') {
    const normalized = raw.trim().toLowerCase();
    if (normalized === 'always' || normalized === 'background' || normalized === 'off') {
      return normalized;
    }
  }
  return 'always';
}

/** Determines whether a finished chat run should trigger a desktop notification. */
export function shouldNotifyChatCompletion(params: {
  mode: ChatNotifyMode;
  isActivelyViewing: boolean;
  cancelled?: boolean | undefined;
}): boolean {
  if (params.cancelled === true || params.mode === 'off') return false;
  if (params.mode === 'always') return true;
  return !params.isActivelyViewing;
}

/** Formats a single-line plain-text notification summary from response Markdown or an error message. */
export function formatNotificationSummary(markdown: string, error?: string, maxChars = 140): string {
  if (!Number.isFinite(maxChars) || maxChars <= 0) return '';
  if (error !== undefined && error !== '') {
    const cleaned = sanitizeSingleLine(error).replace(/^(?:Error|エラー)[:：]\s*/, '');
    const msg = cleaned ? `Error: ${cleaned}` : 'Error: Operation failed';
    return truncateCodePoints(msg, maxChars);
  }
  const preCleaned = markdown.replace(ANSI_CSI_RE, '').replace(DISALLOWED_XML_CONTROL_RE, '');
  const trimmedRaw = preCleaned.trim();
  const preview = trimmedRaw && trimmedRaw !== '*(Empty response)*' && trimmedRaw !== '*(応答が空です)*'
    ? sanitizeSingleLine(extractPlainTextPreview(preCleaned, maxChars))
    : '';
  return truncateCodePoints(preview || 'Response complete', maxChars);
}

/** Strips disallowed XML 1.0 control characters and escapes reserved XML text characters. */
export function escapeXmlText(text: string): string {
  return text
    .replace(DISALLOWED_XML_CONTROL_RE, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/** Builds a valid Windows `ToastGeneric` XML payload with escaped title and body text lines. */
export function buildWindowsToastXml(title: string, body: string): string {
  const cleanTitle = title.replace(DISALLOWED_XML_CONTROL_RE, '').replace(/[\r\n\t]+/g, ' ').trim() || 'Crucible';
  const cleanBody = body.replace(DISALLOWED_XML_CONTROL_RE, '').replace(/[\r\n\t]+/g, ' ').trim();
  return `<toast><visual><binding template="ToastGeneric"><text>${escapeXmlText(cleanTitle)}</text><text>${escapeXmlText(cleanBody)}</text></binding></visual></toast>`;
}

/** Builds a PowerShell WinRT toast script embedding XML via UTF-8 Base64 with safe AUMID resolution and fallback. */
export function buildWindowsToastPowerShellScript(
  xml: string,
  appId?: string,
  options?: { candidateAppIds?: readonly string[] | undefined },
): string {
  const xmlBase64 = Buffer.from(xml, 'utf8').toString('base64');
  const fallbackEscaped = escapePowerShellSingleQuoted(DEFAULT_WINDOWS_TOAST_APP_ID);
  const explicit = sanitizeToastAppInput(appId);
  const lines = [
    "$ErrorActionPreference = 'Stop'",
    '[void][Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime]',
    '[void][Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime]',
    `$xmlText = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${xmlBase64}'))`,
    '$doc = New-Object Windows.Data.Xml.Dom.XmlDocument',
    '$doc.LoadXml($xmlText)',
    '$toast = [Windows.UI.Notifications.ToastNotification]::new($doc)',
    `$fallbackId = '${fallbackEscaped}'`,
  ];
  if (explicit) {
    const escaped = escapePowerShellSingleQuoted(explicit);
    lines.push(
      `try { [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('${escaped}').Show($toast) } catch { [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('${fallbackEscaped}').Show($toast) }`,
    );
    return lines.join('\n');
  }

  const candidates = options?.candidateAppIds !== undefined
    ? filterCandidateAppIds(options.candidateAppIds)
    : [VSCODE_WINDOWS_TOAST_APP_ID];
  const candidateArray = candidates.map((c) => `'${escapePowerShellSingleQuoted(c)}'`).join(', ');
  lines.push(
    '$appId = $fallbackId',
    `$candidates = @(${candidateArray})`,
    'try {',
    '  foreach ($cand in $candidates) {',
    '    if (',
    "      (Test-Path -LiteralPath ('HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Notifications\\Settings\\' + $cand) -ErrorAction SilentlyContinue) -or",
    "      (Test-Path -LiteralPath ('HKCU:\\Software\\Classes\\AppUserModelId\\' + $cand) -ErrorAction SilentlyContinue) -or",
    "      (Test-Path -LiteralPath ('HKLM:\\SOFTWARE\\Classes\\AppUserModelId\\' + $cand) -ErrorAction SilentlyContinue)",
    '    ) {',
    '      $appId = $cand',
    '      break',
    '    }',
    '  }',
    '} catch { }',
    'if ($appId -eq $fallbackId -and $candidates.Count -gt 0) {',
    '  try {',
    '    $startApps = @(Get-StartApps -ErrorAction SilentlyContinue)',
    '    foreach ($cand in $candidates) {',
    '      if ($startApps | Where-Object { $_.AppID -eq $cand } | Select-Object -First 1) {',
    '        $appId = $cand',
    '        break',
    '      }',
    '    }',
    '  } catch { }',
    '}',
    'try { [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($appId).Show($toast) } catch { [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($fallbackId).Show($toast) }',
  );
  return lines.join('\n');
}

/** Encodes a PowerShell script as UTF-16LE Base64 for `-EncodedCommand`. */
export function encodePowerShellCommand(script: string): string {
  return Buffer.from(script, 'utf16le').toString('base64');
}

/** Dispatches a non-blocking desktop notification using Windows toast on win32 or fallback info callback elsewhere. */
export function sendDesktopNotification(payload: ChatNotificationPayload, deps?: DesktopNotificationDeps): void {
  try {
    const platform = deps?.platform ?? process.platform;
    const sessionTitle = sanitizeSingleLine(payload.sessionTitle) || 'Consultation';
    const title = payload.status === 'error' ? `Crucible (Error): ${sessionTitle}` : `Crucible: ${sessionTitle}`;
    const body = sanitizeSingleLine(payload.body) || (payload.status === 'error' ? 'Error: Operation failed' : 'Response complete');

    if (platform !== 'win32') {
      deps?.fallbackInfoFn?.(`${title} — ${body}`);
      return;
    }

    const xml = buildWindowsToastXml(title, body);
    const resolved = resolveWindowsToastAppIdCandidates({
      appName: deps?.appName,
      explicitAppId: deps?.appId,
    });
    const script = resolved.explicit !== undefined
      ? buildWindowsToastPowerShellScript(xml, resolved.explicit)
      : buildWindowsToastPowerShellScript(xml, undefined, { candidateAppIds: resolved.candidates });
    const encoded = encodePowerShellCommand(script);
    const spawnImpl = deps?.spawnFn ?? spawn;
    const child = spawnImpl(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded],
      { stdio: 'ignore', shell: false, windowsHide: true },
    );
    const timeoutMs = typeof deps?.timeoutMs === 'number' && Number.isFinite(deps.timeoutMs) && deps.timeoutMs > 0
      ? deps.timeoutMs
      : DEFAULT_NOTIFICATION_TIMEOUT_MS;
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const clearTimer = (): void => {
      settled = true;
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
    };
    child.on('exit', clearTimer);
    child.on('close', clearTimer);
    child.on('error', clearTimer);
    timer = setTimeout(() => {
      timer = undefined;
      if (settled) return;
      settled = true;
      try { child.kill(); } catch { /* ignore */ }
    }, timeoutMs);
    timer.unref?.();
  } catch { /* non-blocking best-effort */ }
}
