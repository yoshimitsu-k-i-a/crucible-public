import { chatDecisionScopeScript } from './chat-decision-scope.js';
import { queueWaitScript } from '../orchestration/queue-wait.js';
import { ACTIVITY_TREE_CSS, ACTIVITY_TREE_SCRIPT } from './activity-tree.js';
import { escapeHtml } from '../shared/markdown.js';
import { DEFAULT_CHAT_AUTO_ROTATE_TOKENS } from './chat-rotate-defaults.js';

const SAFE_CSP_SOURCE_TOKEN_RE = /^(?:https:\/\/[A-Za-z0-9.*+-]+(?::\d+)?|vscode-webview:\/\/[A-Za-z0-9.*+-]+|vscode-resource:|vscode-webview-resource:)$/i;

const FILE_EXT_BADGES: ReadonlyArray<{ label: string; color: string; rgb: string; exts: readonly string[] }> = [
  { label: 'TS', color: '#3178c6', rgb: '49,120,198', exts: ['.ts', '.mts', '.cts'] },
  { label: 'TSX', color: '#3178c6', rgb: '49,120,198', exts: ['.tsx'] },
  { label: 'JS', color: '#d9a441', rgb: '217,164,65', exts: ['.js', '.mjs', '.cjs', '.jsx'] },
  { label: 'JSON', color: '#d9a441', rgb: '217,164,65', exts: ['.json', '.jsonc', '.jsonl'] },
  { label: 'MD', color: '#4ec9b0', rgb: '78,201,176', exts: ['.md', '.mdx'] },
  { label: 'CSS', color: '#b180d7', rgb: '177,128,215', exts: ['.css', '.scss'] },
  { label: 'HTML', color: '#e06c75', rgb: '224,108,117', exts: ['.html', '.htm'] },
  { label: 'PY', color: '#4b8bbe', rgb: '75,139,190', exts: ['.py'] },
  { label: 'CS', color: '#68a063', rgb: '104,160,99', exts: ['.cs'] },
  { label: 'SH', color: '#68a063', rgb: '104,160,99', exts: ['.sh', '.ps1', '.bat'] },
  { label: 'YAML', color: '#cc8c4b', rgb: '204,140,75', exts: ['.yml', '.yaml'] },
];

function buildFileExtBadgeCss(): string {
  const mkSel = (ext: string): string[] => [
    `.msg a.file-link:not(.att-pill)[data-file$="${ext}" i]::before`,
    `.msg a.file-link:not(.att-pill)[data-file*="${ext}#" i]::before`,
    `.msg a.file-link:not(.att-pill)[data-file*="${ext}:" i]::before`,
  ];
  const allSelectors = FILE_EXT_BADGES.flatMap((g) => g.exts.flatMap(mkSel));
  const baseRule = `${allSelectors.join(',')}{font-family:var(--vscode-editor-font-family,monospace);font-size:9px;font-weight:700;padding:0 3px;border-radius:3px;line-height:1.4;display:inline-block;text-decoration:none;letter-spacing:.02em}`;
  const groupRules = FILE_EXT_BADGES.map((g) => {
    const sels = g.exts.flatMap(mkSel).join(',');
    return `${sels}{content:"${g.label}";color:${g.color};background:rgba(${g.rgb},.14);border:1px solid rgba(${g.rgb},.32)}`;
  });
  return [baseRule, ...groupRules].join('\n');
}

function sanitizeCspSource(raw?: string): string {
  if (!raw) return '';
  const tokens: string[] = [];
  const seen = new Set<string>();
  for (const part of raw.trim().split(/\s+/)) {
    if (!part || !SAFE_CSP_SOURCE_TOKEN_RE.test(part) || seen.has(part)) continue;
    seen.add(part);
    tokens.push(part);
  }
  return tokens.join(' ');
}

export function buildChatWebviewHtml(nonce: string, cspSource?: string): string {
  const safeNonce = escapeHtml(nonce);
  const safeCspSource = sanitizeCspSource(cspSource);
  const csp = safeCspSource
    ? `default-src 'none'; img-src ${safeCspSource}; media-src ${safeCspSource}; style-src 'nonce-${safeNonce}'; script-src 'nonce-${safeNonce}';`
    : `default-src 'none'; style-src 'nonce-${safeNonce}'; script-src 'nonce-${safeNonce}';`;
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<style nonce="${safeNonce}">
*{box-sizing:border-box}
[hidden]{display:none !important}
::-webkit-scrollbar{width:6px;height:6px}
::-webkit-scrollbar-track{background:transparent}
::-webkit-scrollbar-thumb{background:rgba(127,127,127,.32);border-radius:999px}
::-webkit-scrollbar-thumb:hover{background:rgba(127,127,127,.52)}
.sr-only,.session-row-preview,.session-row-sep,.session-row-count{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}
html,body{height:100%;max-width:100%}
body{margin:0;padding:0;height:100vh;display:flex;flex-direction:column;position:relative;overflow:hidden;font-family:var(--vscode-font-family);font-size:var(--vscode-font-size);color:var(--vscode-foreground);background:var(--vscode-sideBar-background);-webkit-font-smoothing:antialiased}
button:focus-visible,input:focus-visible,select:focus-visible,a:focus-visible,summary:focus-visible{outline:1.5px solid var(--vscode-focusBorder,#3794ff);outline-offset:1px}
.app-shell{flex:1;min-height:0;min-width:0;width:100%;display:flex;flex-direction:row;position:relative;overflow:hidden}
.app-shell.is-resizing-sidebar{user-select:none;cursor:col-resize}
.chat-sidebar{width:244px;min-width:180px;max-width:55%;flex-shrink:0;display:flex;flex-direction:column;gap:6px;padding:7px 8px 10px;overflow:hidden;border-right:none;background:var(--vscode-sideBar-background);color:var(--vscode-foreground)}
.cockpit-btn{margin-top:auto;position:relative;min-height:36px;cursor:pointer}
.app-shell.is-sidebar-collapsed .chat-sidebar{position:static;width:44px;min-width:44px;max-width:44px;padding:6px 3px;box-shadow:none;background:var(--vscode-activityBar-background,var(--vscode-sideBar-background));border-right:1px solid var(--vscode-panel-border)}
.is-sidebar-collapsed .chat-sidebar > :not(.session-list,.cockpit-btn),
.is-sidebar-collapsed .cockpit-label,.is-sidebar-collapsed .session-item :is(.session-row-top,.session-row-meta,.session-row-preview,.session-row-actions){display:none}
.is-sidebar-collapsed .cockpit-btn{padding:0}
.is-sidebar-collapsed #openFlowPanelDot{position:absolute;right:2px;top:2px}
.is-sidebar-collapsed .session-list{scrollbar-width:thin;gap:3px}
.is-sidebar-collapsed .session-list .session-item{flex:none;border-radius:5px;border-color:transparent;background:transparent;box-shadow:none}
.is-sidebar-collapsed .session-list .session-item.is-current{border-left:2px solid var(--vscode-focusBorder,#3794ff);background:rgba(127,127,127,.18)}
.is-sidebar-collapsed .session-list .session-item:hover{background:var(--vscode-toolbar-hoverBackground,rgba(127,127,127,.16))}
.is-sidebar-collapsed .session-row{padding:0;justify-content:center;min-height:34px}
.rail-icon{display:none}
.is-sidebar-collapsed .rail-icon{display:block}
.rail-icon.running{color:var(--vscode-charts-blue,#3794ff)}
.rail-icon.decision,.rail-icon.waiting{color:var(--vscode-editorWarning-foreground,#cca700)}
.rail-icon.error{color:var(--vscode-errorForeground,#f48771)}
.rail-icon.unread{color:var(--vscode-charts-green,#4ec9b0)}
.sidebar-resizer{width:6px;margin-left:-3px;margin-right:-3px;flex-shrink:0;position:relative;z-index:15;cursor:col-resize;touch-action:none;background:transparent}
.sidebar-resizer::after{content:"";position:absolute;top:0;bottom:0;left:50%;width:2px;transform:translateX(-50%);background:transparent;transition:background .15s ease}
.sidebar-resizer:hover::after,.sidebar-resizer:focus-visible::after,.sidebar-resizer.is-dragging::after{background:var(--vscode-sash-hoverBorder,var(--vscode-focusBorder,#3794ff))}
.sidebar-resizer:focus-visible{outline:none}
.sidebar-header{display:flex;align-items:center;justify-content:space-between;gap:6px;min-width:0;min-height:28px;padding:0 4px;flex-shrink:0}
.sidebar-title-wrap{display:flex;align-items:center;gap:6px;min-width:0;flex:1}
.sidebar-title{font-size:13px;font-weight:700;letter-spacing:.01em;line-height:1.3;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.sidebar-count-badge{background:rgba(127,127,127,.16);color:var(--vscode-descriptionForeground,var(--vscode-foreground));font-weight:600;padding:0 6px}
.sidebar-count-badge.sr-only{min-width:0;padding:0;border:0}
.sidebar-header-actions{display:flex;align-items:center;gap:2px;flex-shrink:0}
.sidebar-new-btn{width:100%;display:flex;align-items:center;justify-content:center;gap:6px;padding:7px 10px;border-radius:9px;border:1px solid rgba(127,127,127,.28);background:transparent;color:var(--vscode-foreground);font-weight:500;text-align:center;flex-shrink:0;transition:background .15s ease,border-color .15s ease}
.sidebar-new-btn:hover:not(:disabled){background:rgba(127,127,127,.12);border-color:rgba(127,127,127,.45)}
.sidebar-close-btn{width:28px;height:28px;min-width:28px;padding:0;display:inline-flex;align-items:center;justify-content:center;border-radius:7px;border:1px solid transparent;background:transparent;color:var(--vscode-descriptionForeground,var(--vscode-foreground));transition:background .15s ease,color .15s ease}
.sidebar-close-btn:hover:not(:disabled){background:var(--vscode-toolbar-hoverBackground,rgba(127,127,127,.16));color:var(--vscode-foreground);border-color:transparent}
.sidebar-backdrop{position:absolute;inset:0;z-index:34;background:rgba(0,0,0,.48);backdrop-filter:blur(2px)}
.app-shell.is-narrow.is-sidebar-open .chat-sidebar{position:absolute;top:0;bottom:0;left:0;z-index:35;width:min(284px,86vw);min-width:0;max-width:86vw;background:var(--vscode-editorWidget-background,var(--vscode-sideBar-background));box-shadow:10px 0 28px rgba(0,0,0,.5)}
.app-shell.is-narrow .sidebar-resizer{display:none}
.chat-main{position:relative;flex:1;min-width:0;min-height:0;display:flex;flex-direction:column;overflow:hidden}
.topbar{position:relative;z-index:30;display:flex;flex-direction:column;gap:5px;padding:7px 12px;border-bottom:none;background:var(--vscode-sideBar-background);flex-shrink:0}
.topbar-row{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:5px 8px;min-width:0}
.topbar-brand{font-size:13px;font-weight:700;letter-spacing:.01em;line-height:1.3;white-space:nowrap;flex-shrink:0;color:var(--vscode-foreground)}
.sidebar-toggle-btn{position:relative;width:28px;height:28px;min-width:28px;padding:0;display:inline-flex;align-items:center;justify-content:center;border-radius:7px;border:1px solid transparent;background:transparent;color:var(--vscode-descriptionForeground,var(--vscode-foreground));transition:background .15s ease,color .15s ease}
.sidebar-toggle-btn:hover:not(:disabled){background:var(--vscode-toolbar-hoverBackground,rgba(127,127,127,.16));color:var(--vscode-foreground);border-color:transparent}
.sidebar-toggle-btn[aria-expanded="true"]{background:rgba(127,127,127,.14);color:var(--vscode-foreground);border-color:transparent}
.sidebar-toggle-btn[aria-expanded="true"]:hover:not(:disabled){background:rgba(127,127,127,.22);color:var(--vscode-foreground);border-color:transparent}
.sidebar-toggle-icon{display:block;width:16px;height:16px;flex-shrink:0}
.sidebar-toggle-badges{position:absolute;top:3px;right:3px;display:inline-flex;align-items:center;gap:2px;pointer-events:none}
.toggle-status-badge{display:inline-block;width:6px;height:6px;padding:0;border-radius:50%;font-size:0;line-height:0;overflow:hidden;border:none}
.toggle-status-badge.is-running{background:var(--vscode-charts-blue,#3794ff)}
.toggle-status-badge.is-waiting{background:var(--vscode-editorWarning-foreground,#cca700)}
.toggle-status-badge.is-error{background:var(--vscode-errorForeground,#f48771)}
.toggle-status-badge.is-unread{background:var(--vscode-charts-green,var(--vscode-terminal-ansiGreen,#4ec9b0))}
.current-session{flex:1 1 130px;min-width:0;display:flex;align-items:center;gap:7px}
.session-live-dot{width:12px;height:12px;border-radius:50%;flex-shrink:0;border:2px solid rgba(55,148,255,.25);border-top-color:var(--vscode-charts-blue,#3794ff);background:transparent;transform-origin:center}
.current-session-title{min-width:0;flex:1;font-weight:600;font-size:12.5px;line-height:1.35;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.topbar-actions{display:flex;align-items:center;gap:5px;flex-wrap:wrap;flex-shrink:0;max-width:100%}
#topbarNewBtn{width:28px;height:28px;min-width:28px;padding:0;display:inline-flex;align-items:center;justify-content:center;border-radius:7px;font-size:15px;font-weight:500;color:var(--vscode-descriptionForeground,var(--vscode-foreground))}
#topbarNewBtn:hover:not(:disabled){background:var(--vscode-toolbar-hoverBackground,rgba(127,127,127,.16));color:var(--vscode-foreground);border-color:transparent}
.model-select{max-width:210px;min-width:0;flex:0 1 auto}
.model-select:disabled{opacity:.55;cursor:default}
.btn{background:transparent;color:var(--vscode-foreground);border:1px solid transparent;padding:4px 8px;border-radius:5px;cursor:pointer;font-size:11px;line-height:1.25;white-space:nowrap;flex-shrink:0;transition:background .15s ease,border-color .15s ease}
.btn:hover:not(:disabled){background:var(--vscode-toolbar-hoverBackground,rgba(127,127,127,.14));border-color:var(--vscode-panel-border)}
.count-badge{display:inline-flex;align-items:center;justify-content:center;min-width:16px;padding:0 5px;border-radius:999px;font-size:10px;line-height:1.4;font-variant-numeric:tabular-nums;background:var(--vscode-badge-background);color:var(--vscode-badge-foreground)}
.btn-icon{min-width:26px;padding:4px 6px;font-weight:700;letter-spacing:.05em}
.btn-primary{background:var(--vscode-button-background);color:var(--vscode-button-foreground);border-color:transparent}
.btn-primary:hover:not(:disabled){background:var(--vscode-button-hoverBackground);border-color:transparent}
.btn-danger{background:var(--vscode-inputValidation-errorBackground,#5a1d1d);color:var(--vscode-errorForeground,#f48771);border-color:transparent}
.btn-danger:hover:not(:disabled){background:var(--vscode-inputValidation-errorBackground,#5a1d1d);border-color:var(--vscode-errorForeground,#f48771)}
.btn:disabled{opacity:.5;cursor:default}
.session-search-row{display:flex;align-items:center;gap:4px;min-width:0;flex-shrink:0}
.session-search-input{flex:1;min-width:0;width:100%;padding:6px 10px;border-radius:8px;border:1px solid var(--vscode-input-border,var(--vscode-panel-border));background:var(--vscode-input-background);color:var(--vscode-input-foreground);font-family:var(--vscode-font-family);font-size:12px;line-height:1.35;transition:border-color .15s ease,box-shadow .15s ease}
.session-search-input:focus{border-color:var(--vscode-focusBorder,#3794ff);box-shadow:0 0 0 1px rgba(55,148,255,.25);outline:none}
.session-search-input::-webkit-search-cancel-button{-webkit-appearance:none;appearance:none}
.session-search-input::placeholder{color:var(--vscode-input-placeholderForeground,var(--vscode-descriptionForeground,#8c8c8c))}
.session-search-clear{padding:4px 7px;font-weight:700}
.session-panel-meta{font-size:10px;opacity:.62;line-height:1.25;padding:0 5px;flex-shrink:0;font-variant-numeric:tabular-nums;letter-spacing:.01em}
.session-list{list-style:none;margin:0;padding:2px 1px;flex:1 1 auto;min-height:0;overflow-y:auto;overflow-x:hidden;display:flex;flex-direction:column;gap:5px}
.session-item{position:relative;min-width:0;margin:0;padding:0;border-radius:11px;border:1px solid rgba(127,127,127,.16);background:rgba(127,127,127,.04);transition:background .15s ease,border-color .15s ease,box-shadow .15s ease}
.session-item:hover,.session-item:focus-within{background:rgba(127,127,127,.1);border-color:rgba(127,127,127,.28)}
.session-item:focus-within{box-shadow:inset 0 0 0 1px var(--vscode-focusBorder,#3794ff)}
.session-item.is-current{background:linear-gradient(135deg,rgba(55,148,255,.14),var(--vscode-input-background,rgba(127,127,127,.14)));border:1px solid rgba(55,148,255,.28);border-radius:12px 12px 4px 12px;box-shadow:0 2px 8px rgba(0,0,0,.16);color:var(--vscode-foreground)}
.session-item.is-current:hover,.session-item.is-current:focus-within{background:linear-gradient(135deg,rgba(55,148,255,.2),var(--vscode-input-background,rgba(127,127,127,.18)));border-color:rgba(55,148,255,.42);color:var(--vscode-foreground)}
.session-row{position:relative;display:flex;flex-direction:row;align-items:center;justify-content:space-between;gap:6px;width:100%;min-width:0;max-width:100%;min-height:32px;text-align:left;padding:6px 9px;border-radius:8px;border:none;background:transparent;color:inherit;cursor:pointer;font-family:var(--vscode-font-family)}
.session-row:focus-visible{outline:2px solid var(--vscode-focusBorder,#3794ff);outline-offset:-2px}
.session-row.is-current{color:var(--vscode-list-activeSelectionForeground,var(--vscode-foreground))}
.session-row-top{flex:1;min-width:0;display:flex;align-items:center;gap:6px}
.session-row-title-wrap{flex:1;min-width:0;display:flex;align-items:center;gap:7px}
.session-status-dot{width:8px;height:8px;border-radius:50%;flex-shrink:0;display:inline-block}
.session-status-dot.is-running{width:12px;height:12px;border:2px solid rgba(55,148,255,.24);border-top-color:var(--vscode-charts-blue,#3794ff);background:transparent;transform-origin:center}
.session-status-dot.is-waiting{background:var(--vscode-editorWarning-foreground,#cca700);box-shadow:0 0 6px rgba(204,167,0,.45)}
.session-status-dot.is-error{background:var(--vscode-errorForeground,#f48771);box-shadow:0 0 6px rgba(244,135,113,.45)}
.session-status-dot.is-unread{background:var(--vscode-charts-green,var(--vscode-terminal-ansiGreen,#4ec9b0));box-shadow:0 0 6px rgba(78,201,176,.45)}
.session-status-dot.is-read{background:transparent;border:1.5px solid var(--vscode-descriptionForeground,#8c8c8c);opacity:.4}
.session-row-title{min-width:0;flex:1;font-size:12px;font-weight:500;line-height:1.35;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.session-row.is-current .session-row-title{font-weight:600}
.session-row-badges{display:inline-flex;align-items:center;gap:4px;flex-shrink:0}
.session-badge{font-size:9.5px;font-weight:600;line-height:1.35;padding:0 5px;border-radius:999px;white-space:nowrap}
.session-running-badge{background:rgba(55,148,255,.14);border:1px solid rgba(55,148,255,.35);color:var(--vscode-textLink-foreground,#3794ff)}
.session-waiting-badge{background:rgba(204,167,0,.12);border:1px solid rgba(204,167,0,.38);color:var(--vscode-editorWarning-foreground,#cca700)}
.session-error-badge{background:var(--vscode-inputValidation-errorBackground,rgba(244,135,113,.22));border:1px solid var(--vscode-errorForeground,#f48771);color:var(--vscode-errorForeground,#f48771)}
.session-unread-badge{background:rgba(78,201,176,.2);border:1px solid var(--vscode-charts-green,var(--vscode-terminal-ansiGreen,#4ec9b0));color:var(--vscode-foreground)}
.session-row-meta{flex-shrink:0;padding-right:0;font-size:10.5px;line-height:1.25;opacity:.62;white-space:nowrap;font-variant-numeric:tabular-nums;display:flex;align-items:center;transition:opacity .12s ease}
.session-row.is-current .session-row-meta{opacity:.82}
.session-item:hover .session-row-meta,.session-item:focus-within .session-row-meta,.session-item.is-armed-delete .session-row-meta{opacity:0}
.session-row-actions{position:absolute;top:50%;transform:translateY(-50%);right:4px;bottom:auto;z-index:2;display:inline-flex;align-items:center;gap:2px;padding-left:6px;background:var(--vscode-sideBar-background);border-radius:4px;opacity:0;pointer-events:none;transition:opacity .12s ease}
.app-shell.is-narrow .session-row-actions{background:var(--vscode-editorWidget-background,var(--vscode-sideBar-background))}
.session-item:hover .session-row-actions,.session-item:focus-within .session-row-actions,.session-item.is-armed-delete .session-row-actions{opacity:1;pointer-events:auto}
.row-action-btn{border:1px solid transparent;border-radius:4px;padding:1px 5px;font-size:11px;line-height:1.3;cursor:pointer;background:transparent;color:inherit;opacity:.82;font-family:var(--vscode-font-family);white-space:nowrap}
.row-action-btn:hover,.row-action-btn:focus-visible{opacity:1;background:var(--vscode-toolbar-hoverBackground,rgba(127,127,127,.2));border-color:var(--vscode-panel-border)}
.row-delete-btn:hover,.row-delete-btn:focus-visible{color:var(--vscode-errorForeground,#f48771)}
.row-delete-btn.is-armed{opacity:1;background:var(--vscode-inputValidation-errorBackground,#5a1d1d);border-color:var(--vscode-errorForeground,#f48771);color:var(--vscode-errorForeground,#f48771);font-size:10px;font-weight:600;padding:1px 6px}
.session-empty{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:8px;padding:16px 8px;text-align:center;flex:1 1 auto;min-height:0}
.session-empty-text{margin:0;font-size:12px;opacity:.82;max-width:100%;overflow-wrap:anywhere;word-break:break-word}
.orch-dot{width:7px;height:7px;border-radius:50%;flex-shrink:0;display:inline-block;background:var(--vscode-descriptionForeground,#8c8c8c);opacity:.65}
.orch-dot.is-active{width:7px;height:7px;border:none;background:var(--vscode-charts-blue,#3794ff);opacity:1}
.orch-dot.is-waiting{background:var(--vscode-editorWarning-foreground,#cca700);opacity:1}
.orch-dot.is-error{background:var(--vscode-errorForeground,#f48771);opacity:1}
.orch-dot.is-done{background:var(--vscode-charts-green,var(--vscode-terminal-ansiGreen,#4ec9b0));opacity:1}
.orch-dot.is-queued{background:var(--vscode-descriptionForeground,#8c8c8c);opacity:.72}
.orch-queue-banner{font-size:10.5px;line-height:1.35;padding:4px 8px;border-radius:6px;border:1px solid var(--vscode-panel-border);background:var(--vscode-editor-background);color:var(--vscode-descriptionForeground,var(--vscode-foreground));overflow-wrap:anywhere;word-break:break-word}
.orch-queue-banner.is-error{background:var(--vscode-inputValidation-errorBackground,#4b1818);border-color:var(--vscode-inputValidation-errorBorder,#be1100);color:var(--vscode-errorForeground,#f48771)}
.orch-item-slug{min-width:0;font-size:11px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;color:var(--vscode-foreground);text-align:left}
button.orch-item-slug{background:transparent;border:none;padding:0;cursor:pointer;font-family:var(--vscode-font-family);color:var(--vscode-textLink-foreground,#3794ff)}
button.orch-item-slug:hover,button.orch-item-slug:focus-visible{text-decoration:underline}
.orch-stage-pill{flex-shrink:0;font-size:9.5px;font-weight:600;line-height:1.35;padding:1px 6px;border-radius:999px;white-space:nowrap;border:1px solid var(--vscode-panel-border);background:rgba(127,127,127,.12);color:var(--vscode-foreground)}
.orch-stage-pill.is-active{background:rgba(55,148,255,.18);border-color:var(--vscode-textLink-foreground,#3794ff)}
.orch-stage-pill.is-waiting{background:rgba(204,167,0,.16);border-color:var(--vscode-editorWarning-foreground,#cca700);color:var(--vscode-editorWarning-foreground,#cca700)}
.orch-stage-pill.is-error{background:var(--vscode-inputValidation-errorBackground,rgba(244,135,113,.22));border-color:var(--vscode-errorForeground,#f48771);color:var(--vscode-errorForeground,#f48771)}
.orch-stage-pill.is-done{background:rgba(78,201,176,.2);border-color:var(--vscode-charts-green,var(--vscode-terminal-ansiGreen,#4ec9b0))}
.orch-stage-pill.is-queued{opacity:.82}
.orch-item-actions{display:inline-flex;align-items:center;gap:3px;flex-shrink:0}
.orch-action-btn{border:1px solid var(--vscode-panel-border);border-radius:5px;padding:1px 6px;font-size:10px;font-weight:500;line-height:1.35;cursor:pointer;background:var(--vscode-button-secondaryBackground,rgba(127,127,127,.18));color:var(--vscode-button-secondaryForeground,var(--vscode-foreground));font-family:var(--vscode-font-family);white-space:nowrap;transition:background .12s ease,border-color .12s ease}
.orch-action-btn:hover:not(:disabled){background:var(--vscode-button-secondaryHoverBackground,rgba(127,127,127,.28));border-color:var(--vscode-focusBorder,#3794ff)}
.orch-action-btn.is-approve{background:var(--vscode-button-background);color:var(--vscode-button-foreground);border-color:transparent}
.orch-action-btn.is-approve:hover:not(:disabled){background:var(--vscode-button-hoverBackground)}
.orch-action-btn.is-cancel{padding:1px 5px;opacity:.78}
.orch-action-btn.is-cancel:hover:not(:disabled){color:var(--vscode-errorForeground,#f48771);border-color:var(--vscode-errorForeground,#f48771);opacity:1}
.orch-action-btn:disabled{opacity:.48;cursor:default}
.orch-item-reason{font-size:10px;line-height:1.3;color:var(--vscode-descriptionForeground,var(--vscode-foreground));opacity:.85;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.orch-topbar-badge{display:inline-flex;align-items:center;gap:7px;width:100%;min-width:0;padding:4px 9px;border-radius:7px;border:1px solid var(--vscode-panel-border);background:linear-gradient(90deg,rgba(55,148,255,.1),var(--vscode-editor-background,rgba(127,127,127,.08)));color:var(--vscode-foreground);font-family:var(--vscode-font-family);font-size:11px;line-height:1.3;cursor:pointer;text-align:left;transition:border-color .15s ease,background .15s ease}
.orch-topbar-badge:hover,.orch-topbar-badge:focus-visible{background:rgba(55,148,255,.16);border-color:var(--vscode-focusBorder,#3794ff)}
.orch-topbar-text{flex:1;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.wt-bar{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:4px 6px;padding:3px 6px;border-radius:5px;border:1px solid var(--vscode-panel-border);background:var(--vscode-editor-background,rgba(127,127,127,.08));font-size:11px;line-height:1.3}
.wt-bar[hidden]{display:none}
.wt-badge{display:inline-flex;align-items:center;gap:5px;min-width:0;max-width:100%;font-family:var(--vscode-editor-font-family,monospace);font-size:10px;color:var(--vscode-foreground);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.wt-badge.is-busy{color:var(--vscode-textLink-foreground,#3794ff)}
.wt-badge.is-error{color:var(--vscode-errorForeground,#f48771)}
.wt-actions{display:inline-flex;align-items:center;gap:4px;flex-wrap:wrap;flex-shrink:0}
.wt-btn{border:1px solid var(--vscode-panel-border);border-radius:4px;padding:2px 7px;font-size:10px;line-height:1.3;cursor:pointer;background:var(--vscode-button-secondaryBackground,rgba(127,127,127,.18));color:var(--vscode-button-secondaryForeground,var(--vscode-foreground));font-family:var(--vscode-font-family);white-space:nowrap}
.wt-btn:hover:not(:disabled){background:var(--vscode-button-secondaryHoverBackground,rgba(127,127,127,.28));border-color:var(--vscode-focusBorder,#3794ff)}
.wt-btn.is-primary{background:var(--vscode-button-background);color:var(--vscode-button-foreground);border-color:transparent}
.wt-btn.is-primary:hover:not(:disabled){background:var(--vscode-button-hoverBackground)}
.wt-btn:disabled{opacity:.48;cursor:default}
.ctx-strip{display:flex;align-items:center;justify-content:flex-end;padding:0 4px 4px;min-width:0}
.meter{display:inline-flex;align-items:center;min-width:0;max-width:100%;font-size:10px;line-height:1.3;padding:1px 6px;border-radius:999px;background:transparent;color:var(--vscode-descriptionForeground,var(--vscode-foreground));opacity:.78;font-variant-numeric:tabular-nums;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.meter.warn{background:rgba(184,122,0,.14);border:1px solid rgba(204,167,0,.42);color:var(--vscode-editorWarning-foreground,#cca700);opacity:1}
.meter.handoff{background:rgba(55,148,255,.12);border:1px solid rgba(55,148,255,.45);color:var(--vscode-textLink-foreground,#3794ff);opacity:1}
.decision-box{flex:none;max-height:32vh;overflow:auto;overflow-wrap:anywhere;background:var(--vscode-sideBar-background);border-left:3px solid var(--vscode-editorWarning-foreground)}
.decision-box article{padding:9px 14px;border-bottom:1px solid var(--vscode-panel-border)}
.decision-box p,.decision-box ol{margin:5px 0;white-space:pre-wrap}
.decision-box ol{padding-left:24px}
#timeline{flex:1;min-height:0;overflow-y:auto;overflow-x:hidden;padding:14px 16px;display:flex;flex-direction:column;gap:14px;border-top:1px solid var(--vscode-panel-border);background:var(--vscode-editor-background,var(--vscode-sideBar-background))}
.app-shell.is-sidebar-open #currentSessionRunning{display:none}
.app-shell.is-sidebar-open:not(.is-narrow) #timeline{border-left:1px solid var(--vscode-panel-border);border-top-left-radius:12px}
.app-shell.is-sidebar-open:not(.is-narrow) .composer{border-left:1px solid var(--vscode-panel-border)}
.msg{padding:9px 11px;border-radius:10px;line-height:1.55;min-width:0;max-width:100%;overflow-wrap:anywhere;word-break:break-word}
.msg.user{align-self:flex-end;max-width:86%;background:linear-gradient(135deg,rgba(55,148,255,.14),var(--vscode-input-background,rgba(127,127,127,.14)));border:1px solid rgba(55,148,255,.28);border-radius:14px 14px 4px 14px;padding:10px 14px;box-shadow:0 2px 8px rgba(0,0,0,.16)}
.msg.assistant{align-self:flex-start;width:100%;max-width:94%;display:flex;flex-direction:column;padding:11px 14px;border:1px solid var(--vscode-panel-border);border-radius:14px 14px 14px 4px;background:linear-gradient(180deg,var(--vscode-editorWidget-background,rgba(127,127,127,.08)),var(--vscode-sideBar-background,rgba(127,127,127,.05)));box-shadow:0 2px 10px rgba(0,0,0,.16);line-height:1.65}
.msg.assistant > .msg-body{order:1}
.msg.assistant > .msg-atts,.msg.assistant > .inspection-list,.msg.assistant > .msg-suggested-actions{order:1}
.msg.assistant > .msg-meta{order:0;margin-top:0;margin-bottom:7px;opacity:.78;transition:opacity .15s ease}
.msg.assistant:hover > .msg-meta,.msg.assistant:focus-within > .msg-meta{opacity:1}
.msg.assistant > .errbox,.msg.assistant > details.steps,.msg.assistant > #monitor{order:3}
.msg.assistant > .msg-continuations{order:5}
.msg.assistant > .msg-inline-comments,.msg.assistant > .inline-thread{order:6}
.msg.assistant > .inline-thread.is-after-swarm-card{order:0}
.msg.assistant > #inlineCommentEditor{order:6;margin-top:8px}
.msg.assistant.pending{border-color:rgba(55,148,255,.42);box-shadow:0 2px 12px rgba(55,148,255,.12)}
.msg.assistant.pending > .msg-meta{order:0;margin-top:0;margin-bottom:6px;opacity:.92}
.msg.assistant.pending.is-awaiting-body > .msg-body{display:none}
.msg.assistant.pending.is-awaiting-body > #monitor{margin-top:2px}
.msg.system{align-self:center;text-align:center;font-size:11px;opacity:.82;padding:3px 10px;border-radius:999px;background:var(--vscode-editor-background);border:1px solid var(--vscode-panel-border)}
.msg-meta{display:flex;align-items:center;justify-content:space-between;gap:6px;flex-wrap:wrap;margin-bottom:5px;min-width:0}
.msg-meta-user{justify-content:space-between;opacity:.72;transition:opacity .15s ease}
.msg.user:hover > .msg-meta-user,.msg.user:focus-within > .msg-meta-user{opacity:1}
.msg-meta-right{display:inline-flex;align-items:center;gap:6px;margin-left:auto;flex-shrink:0}
.copy-msg-btn{background:transparent;color:var(--vscode-foreground);border:1px solid transparent;border-radius:4px;padding:1px 6px;font-size:10px;line-height:1.25;cursor:pointer;opacity:.78;white-space:nowrap;flex-shrink:0;transition:background .15s ease,border-color .15s ease,opacity .15s ease}
.copy-msg-btn:hover,.copy-msg-btn:focus-visible{opacity:1;background:var(--vscode-toolbar-hoverBackground,rgba(127,127,127,.15));border-color:var(--vscode-panel-border)}
.role-label{font-size:10px;font-weight:600;letter-spacing:.02em;opacity:.8}
.msg-dur{font-size:10px;opacity:.7;font-variant-numeric:tabular-nums}
.msg-time{font-size:10px;opacity:.7;font-variant-numeric:tabular-nums;white-space:nowrap}
.badge{font-size:10px;font-weight:600;padding:1px 6px;border-radius:999px;letter-spacing:.02em;background:var(--vscode-badge-background);color:var(--vscode-badge-foreground)}
.badge-codex{background:rgba(27,130,96,.22);border:1px solid rgba(78,201,176,.45);color:var(--vscode-foreground)}
.badge-antigravity{background:rgba(55,148,255,.18);border:1px solid rgba(55,148,255,.45);color:var(--vscode-foreground)}
.badge-cli{background:var(--vscode-badge-background);color:var(--vscode-badge-foreground)}
.badge-panel{background:rgba(155,89,182,.22);border:1px solid rgba(177,128,215,.5);color:var(--vscode-foreground)}
.pending-pill{display:inline-flex;align-items:center;gap:5px;font-size:10px;font-weight:600;padding:1px 6px;border-radius:999px;background:rgba(55,148,255,.14);border:1px solid var(--vscode-textLink-foreground,#3794ff);color:var(--vscode-textLink-foreground,#3794ff)}
.pending-pill.is-thinking::before,.pending-pill.is-streaming::before{content:'';width:10px;height:10px;border-radius:50%;flex-shrink:0;border:2px solid rgba(55,148,255,.28);border-top-color:var(--vscode-charts-blue,#3794ff);transform-origin:center;animation:crucibleSpin .75s linear infinite}
.pending-pill.is-streaming{opacity:1;background:rgba(55,148,255,.18)}
.pending-pill.is-quiet{animation:none;background:rgba(204,167,0,.14);border-color:var(--vscode-editorWarning-foreground,#cca700);color:var(--vscode-editorWarning-foreground,#cca700)}
@keyframes crucibleSpin{0%{transform:rotate(0deg)}100%{transform:rotate(360deg)}}
.session-live-dot,.session-status-dot.is-running{animation:crucibleSpin .75s linear infinite}
@media (prefers-reduced-motion: reduce){.session-live-dot,.session-status-dot.is-running,.pending-pill.is-thinking::before,.pending-pill.is-streaming::before,.swarm-stage-spinner,.is-jump-flash{animation:none !important}}
.msg-body{min-width:0;max-width:100%}
.msg-body > :first-child{margin-top:0}
.msg-body > :last-child{margin-bottom:0}
.msg-body p{margin:0 0 8px}
.msg-body h1,.msg-body h2,.msg-body h3,.msg-body h4{margin:10px 0 6px;line-height:1.3}
.msg-body h1{font-size:1.16em}.msg-body h2{font-size:1.08em}.msg-body h3,.msg-body h4{font-size:1em}
.msg-body ul,.msg-body ol{margin:4px 0 8px;padding-left:22px}
.msg-body li > ul,.msg-body li > ol{margin:3px 0 4px;padding-left:18px}
.msg-body li{margin:2px 0}
.msg-body li > p{margin:0 0 4px}
.msg-body li > p:last-child{margin-bottom:0}
.msg-body hr{border:none;border-top:1px solid var(--vscode-panel-border);margin:8px 0}
.msg-atts{display:flex;flex-wrap:wrap;gap:6px;margin-top:6px;max-width:100%}
.inspection-list{display:flex;flex-direction:column;gap:6px;margin-top:8px;max-width:100%}
.inspection-card{border:1px solid var(--vscode-panel-border);border-radius:6px;background:var(--vscode-editor-background,rgba(127,127,127,.06));overflow:hidden;max-width:100%}
.inspection-summary{display:flex;flex-wrap:wrap;align-items:center;gap:6px;padding:5px 8px;font-size:11px;font-weight:600;cursor:pointer;list-style:none;user-select:none}
.inspection-summary::-webkit-details-marker{display:none}
.inspection-summary:hover{background:var(--vscode-toolbar-hoverBackground,rgba(127,127,127,.12))}
.inspection-badge{display:inline-flex;align-items:center;padding:0 5px;border-radius:999px;font-size:10px;font-weight:600;border:1px solid var(--vscode-panel-border);background:var(--vscode-sideBar-background);color:var(--vscode-descriptionForeground,var(--vscode-foreground))}
.inspection-body{padding:6px 10px 8px;border-top:1px solid var(--vscode-panel-border);font-size:12px}
.inspection-question{font-size:11px;opacity:.8;margin-bottom:6px;overflow-wrap:anywhere}
.inspection-refs{display:flex;flex-wrap:wrap;gap:5px;margin-top:6px;align-items:center}
.att-pill{display:inline-flex;align-items:center;gap:4px;font-size:11px;padding:2px 7px;border-radius:999px;background:var(--vscode-editor-background);border:1px solid var(--vscode-panel-border);color:var(--vscode-textLink-foreground);text-decoration:none;max-width:100%;overflow-wrap:anywhere;word-break:break-word}
.att-pill:hover{border-color:var(--vscode-focusBorder)}
.md-img-card{display:inline-flex;flex-direction:column;align-items:flex-start;gap:4px;max-width:100%;margin:4px 0;padding:5px;border-radius:6px;border:1px solid var(--vscode-panel-border);background:var(--vscode-sideBar-background);vertical-align:top}
.md-img-card.is-media-error .md-img-btn{display:none}
.md-img-btn,.msg-img-btn,.att-thumb-btn{display:inline-flex;align-items:center;justify-content:center;padding:0;margin:0;border:none;border-radius:4px;background:transparent;cursor:zoom-in;max-width:100%;overflow:hidden}
.md-img-thumb,.msg-att-img{display:block;max-width:100%;max-height:240px;width:auto;height:auto;border-radius:4px;object-fit:contain;background:rgba(0,0,0,.15)}
.md-img-caption{display:block;font-size:11px;line-height:1.3;max-width:100%;overflow-wrap:anywhere;word-break:break-word}
.msg-att-card{display:flex;flex-direction:column;align-items:flex-start;gap:4px;max-width:100%;padding:5px;border-radius:6px;border:1px solid var(--vscode-panel-border);background:var(--vscode-sideBar-background)}
.msg-att-card.is-media-error .msg-img-btn{display:none}
.msg-video-player{display:block;max-width:100%;width:100%;max-height:220px;border-radius:4px;background:#000;object-fit:contain}
.msg-att-actions{display:flex;flex-wrap:wrap;align-items:center;gap:4px;max-width:100%}
.media-error-fallback{display:flex;flex-wrap:wrap;align-items:center;gap:6px;font-size:11px;padding:4px 6px;border-radius:4px;border:1px solid var(--vscode-panel-border);background:var(--vscode-editor-background);max-width:100%}
.media-lightbox{position:fixed;inset:0;z-index:80;display:flex;align-items:center;justify-content:center;padding:12px}
.media-lightbox-backdrop{position:absolute;inset:0;background:rgba(0,0,0,.76)}
.media-lightbox-dialog{position:relative;z-index:1;display:flex;flex-direction:column;gap:8px;max-width:min(96vw,960px);max-height:92vh;width:100%;padding:10px;border-radius:8px;border:1px solid var(--vscode-panel-border);background:var(--vscode-editorWidget-background,var(--vscode-editor-background));box-shadow:0 10px 32px rgba(0,0,0,.55)}
.media-lightbox-header{display:flex;align-items:center;justify-content:space-between;gap:8px;min-width:0}
.media-lightbox-title{flex:1;min-width:0;font-size:12px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.media-lightbox-actions{display:inline-flex;align-items:center;gap:4px;flex-shrink:0}
.media-lightbox-stage{display:flex;flex-direction:column;align-items:center;justify-content:center;min-height:120px;max-height:calc(92vh - 64px);overflow:auto}
.media-lightbox-img,.media-lightbox-video{display:block;max-width:100%;max-height:calc(92vh - 72px);width:auto;height:auto;object-fit:contain;border-radius:4px}
.code-wrap{margin:9px 0;max-width:100%;border:1px solid var(--vscode-panel-border);border-radius:8px;overflow:hidden;background:var(--vscode-textCodeBlock-background)}
.code-head{display:flex;justify-content:space-between;align-items:center;padding:4px 10px;font-size:11px;opacity:.78;border-bottom:1px solid var(--vscode-panel-border);background:rgba(127,127,127,.05)}
.copy-code-btn{background:transparent;color:var(--vscode-foreground);border:1px solid transparent;border-radius:4px;padding:1px 6px;font-size:10px;cursor:pointer;opacity:.78;transition:background .15s ease,border-color .15s ease,opacity .15s ease}
.copy-code-btn:hover,.copy-code-btn:focus-visible{opacity:1;background:var(--vscode-toolbar-hoverBackground,rgba(127,127,127,.15));border-color:var(--vscode-panel-border)}
.msg pre{background:var(--vscode-textCodeBlock-background);padding:10px 12px;border-radius:4px;max-width:100%;overflow-x:auto;font-size:12px;line-height:1.5;margin:0}
.msg code{font-family:var(--vscode-editor-font-family);background:var(--vscode-textCodeBlock-background);padding:1px 4px;border-radius:3px;overflow-wrap:anywhere;word-break:break-word}
.msg pre code{padding:0;background:none;overflow-wrap:normal;word-break:normal}
.mermaid-wrap{margin:7px 0;max-width:100%;border:1px solid var(--vscode-panel-border);border-radius:6px;overflow:hidden;background:var(--vscode-editorWidget-background,var(--vscode-textCodeBlock-background))}
.mermaid-head{display:flex;justify-content:space-between;align-items:center;gap:6px;padding:3px 8px;font-size:11px;opacity:.9;border-bottom:1px solid var(--vscode-panel-border);background:rgba(127,127,127,.08)}
.mermaid-label{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.mermaid-head-actions{display:inline-flex;align-items:center;gap:4px;flex-shrink:0}
.mermaid-toggle-btn{background:transparent;color:var(--vscode-foreground);border:1px solid var(--vscode-panel-border);border-radius:3px;padding:1px 6px;font-size:10px;cursor:pointer;opacity:.85}
.mermaid-toggle-btn:hover,.mermaid-toggle-btn[aria-pressed="true"]{opacity:1;background:rgba(127,127,127,.18)}
.mermaid-canvas{padding:10px;max-width:100%;overflow-x:auto;overflow-y:hidden;background:var(--vscode-editor-background)}
.mermaid-canvas svg{display:block;max-width:100%;height:auto;margin:0 auto}
.mermaid-source{border-radius:0}
.mmd-svg{font-family:var(--vscode-font-family);font-size:13px;color:var(--vscode-editor-foreground,var(--vscode-foreground))}
.mmd-node{fill:var(--vscode-editorWidget-background,var(--vscode-sideBar-background,#252526));stroke:var(--vscode-textLink-foreground,#3794ff);stroke-width:1.4}
.mmd-node.mmd-state-active{fill:rgba(55,148,255,.18);stroke:var(--vscode-charts-blue,#3794ff);stroke-width:2.4;filter:drop-shadow(0 0 6px rgba(55,148,255,.36))}
.mmd-node.mmd-state-done{fill:rgba(115,201,145,.13);stroke:var(--vscode-testing-iconPassed,#73c991);stroke-width:1.7}
.mmd-node.mmd-state-failed{fill:rgba(244,135,113,.15);stroke:var(--vscode-errorForeground,#f48771);stroke-width:2}
.mmd-node.mmd-state-blocked{fill:rgba(204,167,0,.15);stroke:var(--vscode-editorWarning-foreground,#cca700);stroke-width:2}
.mmd-node.mmd-state-idle,.mmd-node.mmd-state-queued{stroke-dasharray:4 3;opacity:.76}
.swarm-summary-card{align-self:flex-start;width:100%;max-width:100%;display:flex;flex-direction:column;gap:5px;padding:7px 10px;border:1px solid rgba(127,127,127,.24);border-radius:9px;background:rgba(127,127,127,.06);min-width:0;flex-shrink:0}
.swarm-summary-card.is-standalone{max-width:94%;margin:4px 0 8px}
.swarm-summary-card.is-embedded{margin:2px 0 8px}
.swarm-summary-card.is-active{border-color:rgba(55,148,255,.42);background:rgba(55,148,255,.06)}
.swarm-summary-card.is-waiting{border-color:rgba(204,167,0,.42);background:rgba(204,167,0,.06)}
.swarm-summary-card.is-error{border-color:rgba(244,135,113,.45);background:rgba(244,135,113,.07)}
.swarm-summary-row{display:flex;align-items:center;justify-content:space-between;gap:8px;min-width:0;flex-wrap:wrap}
.swarm-summary-lead{display:inline-flex;align-items:center;gap:6px;min-width:0;flex:1 1 150px;overflow:hidden}
.swarm-summary-title{font-size:11px;font-weight:700;white-space:nowrap;flex-shrink:0}
.swarm-summary-meta{font-size:11px;opacity:.85;overflow-wrap:anywhere;min-width:0}
.swarm-summary-actions{display:inline-flex;align-items:center;gap:5px;flex-shrink:0;margin-left:auto}
.swarm-summary-pills{display:flex;flex-wrap:wrap;gap:4px;min-width:0}
.swarm-summary-pill{display:inline-flex;align-items:center;gap:4px;padding:1px 7px;border-radius:999px;font-size:10px;line-height:1.35;border:1px solid rgba(127,127,127,.26);background:rgba(127,127,127,.08);white-space:nowrap;max-width:100%;overflow:hidden;text-overflow:ellipsis}
.swarm-summary-pill.is-active{border-color:rgba(55,148,255,.48);background:rgba(55,148,255,.13)}
.swarm-summary-pill.is-waiting{border-color:rgba(204,167,0,.48);background:rgba(204,167,0,.12)}
.swarm-summary-pill.is-error{border-color:rgba(244,135,113,.5);background:rgba(244,135,113,.13)}
.swarm-summary-spinner{width:9px;height:9px;border-radius:50%;flex-shrink:0;border:2px solid rgba(55,148,255,.28);border-top-color:var(--vscode-charts-blue,#60b0ff);transform-origin:center;animation:crucibleSpin .75s linear infinite}
.msg-continuations{margin-top:10px;padding-top:9px;border-top:1px solid rgba(127,127,127,.18);display:flex;flex-direction:column;gap:7px;min-width:0}
.msg-continuation-item{padding:7px 10px;border-radius:9px;border:1px solid rgba(127,127,127,.18);background:rgba(127,127,127,.05);display:flex;flex-direction:column;gap:4px;min-width:0}
.msg-continuation-item.is-done{border-color:rgba(115,201,145,.32);background:rgba(115,201,145,.05)}
.msg-continuation-item.is-error{border-color:rgba(244,135,113,.35);background:rgba(244,135,113,.06)}
.msg-continuation-head{display:flex;align-items:center;justify-content:space-between;gap:6px;flex-wrap:wrap;min-width:0;opacity:.85}
.msg-continuation-head-left{display:inline-flex;align-items:center;gap:6px;min-width:0;flex-wrap:wrap}
.msg-continuation-label{font-size:10px;font-weight:700;letter-spacing:.02em;padding:0 6px;border-radius:999px;border:1px solid rgba(127,127,127,.26);background:rgba(127,127,127,.12)}
.msg-continuation-item.is-done .msg-continuation-label{border-color:rgba(115,201,145,.45);color:var(--vscode-testing-iconPassed,#73c991);background:rgba(115,201,145,.12)}
.msg-continuation-item.is-error .msg-continuation-label{border-color:rgba(244,135,113,.5);color:var(--vscode-errorForeground,#f48771);background:rgba(244,135,113,.12)}
.comment-msg-btn{background:transparent;color:var(--vscode-foreground);border:1px solid transparent;border-radius:4px;padding:1px 6px;font-size:10px;line-height:1.25;cursor:pointer;opacity:.76;white-space:nowrap;flex-shrink:0;transition:background .15s ease,border-color .15s ease,opacity .15s ease}
.comment-msg-btn:hover,.comment-msg-btn:focus-visible{opacity:1;background:rgba(55,148,255,.14);border-color:rgba(55,148,255,.4)}
.swarm-act-col{text-align:center !important;padding:4px 8px !important;white-space:nowrap}
.swarm-table-toolbar{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;min-width:0}
.swarm-table-caption{font-size:10.5px;font-weight:600;opacity:.75}
.swarm-group-seg{display:inline-flex;align-items:center;gap:2px;padding:2px;border-radius:7px;border:1px solid rgba(127,127,127,.22);background:rgba(127,127,127,.08)}
.swarm-seg-btn{border:none;border-radius:5px;padding:2px 8px;font-size:10.5px;font-weight:500;line-height:1.35;cursor:pointer;background:transparent;color:var(--vscode-descriptionForeground,var(--vscode-foreground));font-family:var(--vscode-font-family);white-space:nowrap;transition:background .12s ease,color .12s ease}
.swarm-seg-btn:hover{background:rgba(127,127,127,.16);color:var(--vscode-foreground)}
.swarm-seg-btn.is-active{background:rgba(55,148,255,.22);color:var(--vscode-foreground);font-weight:600}
.swarm-table tr.swarm-group-row{background:rgba(127,127,127,.065)}
.swarm-table tr.swarm-group-row td{font-weight:600;border-bottom-color:rgba(127,127,127,.2)}
.swarm-group-sub{margin-left:6px;font-size:10px;font-weight:500;opacity:.68}
.swarm-group-label{font-size:10px;font-weight:600;opacity:.72}
.swarm-table td.swarm-group-key-cell{vertical-align:top;padding-top:6px;border-right:1px solid rgba(127,127,127,.16);border-bottom:1px solid rgba(127,127,127,.26);background:rgba(127,127,127,.04)}
.swarm-table td.swarm-group-key-cell.is-hotspot{border-left:2px solid var(--vscode-editorWarning-foreground,#cca700);background:rgba(204,167,0,.06)}
.swarm-table tr.swarm-group-end td{border-bottom:1px solid rgba(127,127,127,.26)}
.swarm-group-key-meta{display:block;margin-top:2px;font-size:10px;font-weight:500;opacity:.65}
.swarm-key-ix-row{display:flex;flex-wrap:wrap;gap:3px;margin-top:4px;white-space:normal}
.swarm-key-ix-chip{display:inline-flex;align-items:center;padding:0 5px;border-radius:999px;font-size:9.5px;font-weight:600;line-height:1.4;border:1px solid rgba(127,127,127,.28);background:rgba(127,127,127,.1);color:var(--vscode-foreground);white-space:nowrap;font-variant-numeric:tabular-nums}
.swarm-key-ix-chip.is-warn{border-color:rgba(204,167,0,.5);background:rgba(204,167,0,.14);color:var(--vscode-editorWarning-foreground,#cca700)}
.swarm-key-ix-chip.is-hot{border-color:rgba(244,135,113,.55);background:rgba(244,135,113,.15);color:var(--vscode-errorForeground,#f48771)}
.swarm-inline-ix{display:inline-flex;align-items:center;margin-left:5px;padding:0 5px;border-radius:999px;font-size:9px;font-weight:600;line-height:1.35;border:1px solid rgba(204,167,0,.45);background:rgba(204,167,0,.13);color:var(--vscode-editorWarning-foreground,#cca700);white-space:nowrap;font-variant-numeric:tabular-nums}
.swarm-table td.swarm-metric-td{padding:3px 6px}
.swarm-bar-cell{position:relative;display:flex;align-items:center;justify-content:flex-end;min-width:58px;padding:2px 6px;border-radius:4px;overflow:hidden}
.swarm-bar-svg{position:absolute;inset:0;width:100%;height:100%;pointer-events:none;z-index:0}
.swarm-bar-val{position:relative;z-index:1;font-variant-numeric:tabular-nums}
.swarm-bar-fill.is-dur{fill:rgba(55,148,255,.18)}
.swarm-bar-fill.is-tok{fill:rgba(177,128,215,.2)}
.swarm-bar-fill.is-cost{fill:rgba(78,201,176,.18)}
.swarm-bar-fill.is-warn{fill:rgba(204,167,0,.22)}
.swarm-bar-fill.is-high{fill:rgba(244,135,113,.24)}
.swarm-row-comment-btn{background:transparent;color:var(--vscode-descriptionForeground,var(--vscode-foreground));border:1px solid transparent;border-radius:4px;padding:1px 4px;font-size:11px;line-height:1.2;cursor:pointer;opacity:.62;transition:opacity .12s ease,background .12s ease,border-color .12s ease}
.swarm-table tbody tr:hover .swarm-row-comment-btn,.swarm-row-comment-btn:focus-visible,.swarm-row-comment-btn:hover{opacity:1;background:rgba(55,148,255,.14);border-color:rgba(55,148,255,.42)}
.block-comment-trigger,.selection-comment-btn{position:absolute;z-index:22;border:1px solid rgba(55,148,255,.45);border-radius:999px;padding:2px 8px;font-size:10.5px;font-weight:600;line-height:1.35;cursor:pointer;background:var(--vscode-editorWidget-background,var(--vscode-editor-background));color:var(--vscode-foreground);box-shadow:0 2px 10px rgba(0,0,0,.35);white-space:nowrap;transition:background .12s ease,border-color .12s ease}
.block-comment-trigger:hover,.selection-comment-btn:hover,.block-comment-trigger:focus-visible,.selection-comment-btn:focus-visible{background:rgba(55,148,255,.22);border-color:var(--vscode-focusBorder,#3794ff)}
.inline-comment-editor{margin:6px 0;padding:8px 10px;border-radius:10px;border:1px solid rgba(55,148,255,.42);background:rgba(55,148,255,.06);display:flex;flex-direction:column;gap:6px;min-width:0}
.inline-comment-head{display:flex;align-items:center;justify-content:space-between;gap:6px;min-width:0}
.inline-comment-tag{font-size:10.5px;font-weight:700;color:var(--vscode-textLink-foreground,#3794ff);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.inline-comment-close{padding:1px 6px;font-size:12px;line-height:1;opacity:.8}
.inline-comment-quote{font-size:11px;line-height:1.38;padding:4px 8px;border-left:2.5px solid rgba(55,148,255,.5);background:rgba(127,127,127,.08);border-radius:0 5px 5px 0;opacity:.88;white-space:pre-wrap;overflow-wrap:anywhere;word-break:break-word;max-height:76px;overflow-y:auto}
.inline-comment-input{width:100%;min-height:52px;max-height:150px;resize:vertical;padding:6px 8px;border-radius:7px;border:1px solid var(--vscode-input-border,var(--vscode-panel-border));background:var(--vscode-input-background);color:var(--vscode-input-foreground);font-family:var(--vscode-font-family);font-size:12px;line-height:1.45;outline:none}
.inline-comment-input:focus{border-color:var(--vscode-focusBorder,#3794ff);box-shadow:0 0 0 1px rgba(55,148,255,.25)}
.inline-comment-actions{display:flex;align-items:center;justify-content:space-between;gap:6px;flex-wrap:wrap}
.inline-comment-hint{font-size:10px;opacity:.65}
.inline-comment-btns{display:inline-flex;align-items:center;gap:5px;margin-left:auto}
.msg-inline-comments{margin-top:9px;margin-left:4px;padding-left:10px;border-left:2px solid rgba(127,127,127,.28);display:flex;flex-direction:column;gap:6px;min-width:0}
.inline-thread{margin:6px 0 8px 6px;padding:7px 10px 7px 11px;border-left:2.5px solid rgba(55,148,255,.55);border-radius:0 9px 9px 0;background:rgba(55,148,255,.05);display:flex;flex-direction:column;gap:7px;min-width:0}
.inline-thread-turn{display:flex;flex-direction:column;gap:5px;min-width:0}
.inline-thread-turn + .inline-thread-turn{padding-top:6px;border-top:1px solid rgba(127,127,127,.2)}
.inline-thread-user{display:flex;flex-direction:column;gap:3px;padding:5px 8px;border-radius:7px;background:rgba(55,148,255,.1);border:1px solid rgba(55,148,255,.26);min-width:0}
.inline-thread-user-head{display:flex;align-items:center;gap:6px;flex-wrap:wrap;font-size:10px;opacity:.85}
.inline-thread-user-text{font-size:12px;line-height:1.45;white-space:pre-wrap;overflow-wrap:anywhere;word-break:break-word}
.inline-thread-reply{display:flex;flex-direction:column;gap:4px;padding:5px 8px;border-radius:7px;background:var(--vscode-editor-background);border:1px solid rgba(127,127,127,.22);min-width:0}
.inline-thread-reply-head{display:flex;align-items:center;justify-content:space-between;gap:6px;font-size:10px;opacity:.82}
.inline-thread-reply-meta{display:inline-flex;align-items:center;gap:5px;min-width:0}
.inline-thread-reply-body{font-size:12px;line-height:1.45;min-width:0}
.inline-thread-reply-body > :first-child{margin-top:0}
.inline-thread-reply-body > :last-child{margin-bottom:0}
.inline-thread-actions{display:flex;align-items:center;justify-content:flex-end;gap:6px}
.inline-thread-reply-btn{background:transparent;border:1px solid rgba(127,127,127,.28);border-radius:999px;padding:1px 8px;font-size:10px;font-weight:600;line-height:1.4;color:var(--vscode-textLink-foreground,#60b0ff);cursor:pointer}
.inline-thread-reply-btn:hover,.inline-thread-reply-btn:focus-visible{background:rgba(55,148,255,.16);border-color:rgba(55,148,255,.55);outline:none}
.inline-thread-reply-btn:disabled{opacity:.45;cursor:not-allowed}
.inline-thread > .msg.assistant.pending{margin:2px 0 0;max-width:100%}
.swarm-panel.is-turn-panel{margin:6px 0 10px}
.swarm-turn-body{display:flex;flex-direction:column;gap:6px;min-width:0}
.inline-comment-card{padding:6px 10px;border-radius:8px;border:1px solid rgba(127,127,127,.26);background:rgba(127,127,127,.06);display:flex;flex-direction:column;gap:3px;min-width:0;transition:border-color .15s ease,background .15s ease}
.inline-comment-card.is-draft{border-color:rgba(55,148,255,.42);background:rgba(55,148,255,.075)}
.inline-comment-card.is-sent{border-color:rgba(127,127,127,.26);background:rgba(127,127,127,.055)}
.inline-comment-card.is-sent:hover{border-color:rgba(55,148,255,.35);background:rgba(55,148,255,.05)}
.inline-comment-card-head{display:flex;align-items:center;justify-content:space-between;gap:6px;min-width:0;flex-wrap:wrap}
.inline-comment-card-meta{display:inline-flex;align-items:center;gap:5px;min-width:0;flex:1;flex-wrap:wrap}
.inline-comment-card-label{font-size:10px;font-weight:700;color:var(--vscode-textLink-foreground,#3794ff);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.inline-comment-card.is-sent .inline-comment-card-label{color:var(--vscode-descriptionForeground,var(--vscode-foreground))}
.cmt-state-pill{font-size:9px;font-weight:700;padding:0 5px;border-radius:999px;line-height:1.45;border:1px solid rgba(127,127,127,.3);background:rgba(127,127,127,.14);color:var(--vscode-foreground);white-space:nowrap}
.cmt-state-pill.is-draft{border-color:rgba(55,148,255,.5);background:rgba(55,148,255,.16);color:var(--vscode-textLink-foreground,#60b0ff)}
.cmt-state-pill.is-sent{border-color:rgba(115,201,145,.42);background:rgba(115,201,145,.12);color:var(--vscode-testing-iconPassed,#73c991)}
.cmt-task-pill{font-family:var(--vscode-editor-font-family,monospace);font-size:9.5px;font-weight:600;padding:0 5px;border-radius:4px;line-height:1.45;border:1px solid rgba(55,148,255,.32);background:rgba(55,148,255,.1);color:var(--vscode-textLink-foreground,#60b0ff);white-space:nowrap;max-width:180px;overflow:hidden;text-overflow:ellipsis}
.cmt-jump-btn{background:rgba(127,127,127,.1);border:1px solid rgba(127,127,127,.26);border-radius:999px;padding:1px 7px;font-size:9.5px;font-weight:600;line-height:1.35;color:var(--vscode-textLink-foreground,#60b0ff);cursor:pointer;white-space:nowrap;transition:background .15s ease,border-color .15s ease}
.cmt-jump-btn:hover,.cmt-jump-btn:focus-visible{background:rgba(55,148,255,.18);border-color:rgba(55,148,255,.55);outline:none}
.user-comment-refs{display:flex;flex-wrap:wrap;gap:4px;margin-bottom:6px}
.user-ref-chip{display:inline-flex;align-items:center;gap:4px;padding:2px 7px;border-radius:999px;border:1px solid rgba(55,148,255,.32);background:rgba(55,148,255,.1);color:var(--vscode-foreground);font-size:10px;line-height:1.3;cursor:pointer;max-width:100%;transition:background .15s ease,border-color .15s ease}
.user-ref-chip:hover,.user-ref-chip:focus-visible{background:rgba(55,148,255,.2);border-color:rgba(55,148,255,.6);outline:none}
.user-ref-chip-arrow{color:var(--vscode-textLink-foreground,#60b0ff);font-weight:700}
@keyframes crucibleJumpFlash{0%{box-shadow:0 0 0 2px rgba(55,148,255,.8),0 0 18px rgba(55,148,255,.35)}100%{box-shadow:0 0 0 0 rgba(55,148,255,0)}}
.is-jump-flash{animation:crucibleJumpFlash 1.2s ease-out}
.inline-comment-card-actions{display:inline-flex;align-items:center;gap:2px;flex-shrink:0}
.inline-comment-card-btn{background:transparent;border:1px solid transparent;border-radius:4px;padding:0 5px;font-size:10.5px;line-height:1.35;color:var(--vscode-foreground);opacity:.78;cursor:pointer}
.inline-comment-card-btn:hover{opacity:1;background:rgba(127,127,127,.18);border-color:var(--vscode-panel-border)}
.inline-comment-card-btn.is-remove:hover{color:var(--vscode-errorForeground,#f48771);border-color:rgba(244,135,113,.45)}
.inline-comment-card-quote{font-size:10.5px;opacity:.78;padding-left:6px;border-left:2px solid rgba(55,148,255,.4);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.inline-comment-card.is-sent .inline-comment-card-quote{border-left-color:rgba(127,127,127,.45)}
.inline-comment-card-text{font-size:11.5px;line-height:1.4;white-space:pre-wrap;overflow-wrap:anywhere;word-break:break-word}
.comment-tray{display:flex;flex-direction:column;gap:4px;padding:5px 8px;border-radius:9px;border:1px solid rgba(55,148,255,.32);background:rgba(55,148,255,.07);min-width:0}
.comment-tray-head{display:flex;align-items:center;justify-content:space-between;gap:6px;font-size:10.5px;font-weight:700;color:var(--vscode-textLink-foreground,#3794ff)}
.comment-tray-clear{background:transparent;border:none;color:var(--vscode-descriptionForeground,var(--vscode-foreground));font-size:10px;cursor:pointer;padding:1px 5px;border-radius:4px}
.comment-tray-clear:hover{background:rgba(127,127,127,.18);color:var(--vscode-foreground)}
.comment-tray-list{display:flex;flex-direction:column;gap:3px;max-height:110px;overflow-y:auto}
.comment-tray-item{display:flex;align-items:center;gap:6px;padding:2px 6px;border-radius:6px;background:rgba(127,127,127,.08);min-width:0;font-size:11px}
.comment-tray-item-body{flex:1;min-width:0;display:flex;flex-direction:column;gap:1px}
.comment-tray-item-head{display:flex;align-items:center;gap:5px;min-width:0}
.comment-tray-quote{font-size:10px;opacity:.72;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.comment-tray-text{font-size:11px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.swarm-head{display:flex;align-items:center;justify-content:space-between;gap:8px;min-width:0;flex-wrap:wrap}
.swarm-title-wrap{display:flex;align-items:center;gap:7px;min-width:0;flex:1;flex-wrap:wrap;overflow:hidden}
.swarm-title-lead{display:inline-flex;align-items:center;gap:6px;white-space:nowrap;flex-shrink:0}
.swarm-title{font-size:11.5px;font-weight:700;letter-spacing:.02em;white-space:nowrap}
.swarm-ball-chip{font-size:10.5px;font-weight:600;padding:2px 8px;border-radius:999px;border:1px solid var(--vscode-panel-border);background:var(--vscode-editor-background);color:var(--vscode-descriptionForeground,var(--vscode-foreground));white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:100%}
.swarm-ball-chip.is-active{border-color:rgba(55,148,255,.55);color:var(--vscode-foreground);background:rgba(55,148,255,.16);box-shadow:0 0 10px rgba(55,148,255,.18)}
.swarm-actions{display:flex;align-items:center;gap:4px;flex-shrink:0}
.swarm-btn{padding:3px 8px;font-size:10.5px;line-height:1.3;border-radius:6px;border:1px solid var(--vscode-panel-border);background:rgba(127,127,127,.08)}
.swarm-btn:hover:not(:disabled){background:rgba(127,127,127,.2);border-color:var(--vscode-focusBorder,#3794ff)}
.swarm-body{display:flex;flex-direction:column;gap:5px;min-width:0}
.swarm-flow-board{display:flex;flex-direction:column;gap:6px;padding:8px;border:1px solid var(--vscode-panel-border);border-radius:10px;background:var(--vscode-editor-background);min-width:0}
.swarm-flow-grid{display:grid;grid-template-columns:minmax(154px,188px) 22px minmax(0,1fr) 22px minmax(148px,182px);gap:6px;align-items:stretch;min-width:0}
.swarm-col-edge{display:flex;align-items:center;justify-content:center;min-width:0}
.swarm-col-card{display:flex;flex-direction:column;gap:5px;padding:7px 9px;border-radius:9px;border:1px solid rgba(127,127,127,.22);background:rgba(127,127,127,.04);min-width:0}
.swarm-col-card.is-orch{border-color:rgba(115,201,145,.42);background:rgba(115,201,145,.05)}
.swarm-col-card.is-orch.is-active{border-color:rgba(55,148,255,.65);background:rgba(55,148,255,.07)}
.swarm-col-card.is-integration{border-color:rgba(177,128,215,.36);background:rgba(177,128,215,.04)}
.swarm-col-card.is-integration.is-active{border-color:rgba(55,148,255,.65);background:rgba(55,148,255,.07)}
.swarm-col-head{display:flex;align-items:center;justify-content:space-between;gap:5px;min-width:0}
.swarm-col-title-wrap{display:inline-flex;align-items:center;gap:6px;min-width:0}
.swarm-col-title{font-size:11px;font-weight:700;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.swarm-orch-metrics{display:flex;flex-direction:column;gap:4px;min-width:0}
.swarm-metric-row{display:flex;align-items:center;justify-content:space-between;gap:6px;padding:3px 6px;border-radius:6px;background:rgba(127,127,127,.07);font-size:10.5px;min-width:0}
.swarm-metric-row.is-warn{background:rgba(204,167,0,.12);border:1px solid rgba(204,167,0,.35)}
.swarm-metric-row.is-active{background:rgba(55,148,255,.12);border:1px solid rgba(55,148,255,.38)}
.swarm-metric-k{opacity:.82;white-space:nowrap}
.swarm-metric-v{display:inline-flex;align-items:center;gap:4px;font-weight:700;font-variant-numeric:tabular-nums;white-space:nowrap}
.swarm-metric-open{font-size:9.5px;padding:0 4px;border-radius:999px;background:rgba(204,167,0,.2);color:var(--vscode-editorWarning-foreground,#cca700)}
.swarm-esc-pill{font-size:9.5px;font-weight:600;padding:0 5px;border-radius:999px;border:1px solid rgba(204,167,0,.45);background:rgba(204,167,0,.14);color:var(--vscode-editorWarning-foreground,#cca700);white-space:nowrap}
.swarm-ix-pill{font-size:9.5px;font-weight:600;padding:0 5px;border-radius:999px;border:1px solid rgba(127,127,127,.3);background:rgba(127,127,127,.1);color:var(--vscode-foreground);white-space:nowrap;font-variant-numeric:tabular-nums}
.swarm-ix-pill.is-warn{border-color:rgba(204,167,0,.5);background:rgba(204,167,0,.14);color:var(--vscode-editorWarning-foreground,#cca700)}
.swarm-rework-pill{font-size:9.5px;font-weight:600;padding:0 5px;border-radius:999px;border:1px solid rgba(244,135,113,.55);background:rgba(244,135,113,.15);color:var(--vscode-errorForeground,#f48771);white-space:nowrap;font-variant-numeric:tabular-nums}
.swarm-hotspot-pill{font-size:9.5px;font-weight:700;padding:0 6px;border-radius:999px;border:1px solid rgba(244,135,113,.65);background:rgba(244,135,113,.2);color:var(--vscode-errorForeground,#f48771);white-space:nowrap}
.swarm-integ-stack{display:flex;flex-direction:column;gap:6px;align-items:stretch;min-width:0}
.swarm-integ-meta{font-size:10px;opacity:.75;line-height:1.35}
.swarm-flow-lanes{display:flex;flex-direction:column;gap:7px;min-width:0}
.swarm-col-workers{justify-content:center}
@media (max-width:740px){.swarm-flow-grid{grid-template-columns:1fr;gap:7px}.swarm-col-edge{display:none}}
.swarm-lane{display:flex;flex-direction:column;gap:5px;padding:6px 9px;border-radius:9px;border:1px solid rgba(127,127,127,.18);background:rgba(127,127,127,.04);min-width:0;transition:border-color .15s ease,background .15s ease}
.swarm-lane.is-active{border-color:rgba(55,148,255,.38);background:rgba(55,148,255,.04)}
.swarm-lane.is-error{border-color:rgba(244,135,113,.36);background:rgba(244,135,113,.04)}
.swarm-lane.is-waiting{border-color:rgba(204,167,0,.34);background:rgba(204,167,0,.04)}
.swarm-lane.is-hotspot{border-left:3px solid var(--vscode-errorForeground,#f48771)}
.swarm-lane-head{display:flex;align-items:center;justify-content:space-between;gap:6px;flex-wrap:wrap;min-width:0}
.swarm-lane-title{display:inline-flex;align-items:center;gap:6px;min-width:0;flex:1 1 160px;flex-wrap:wrap}
.swarm-lane-reason{font-size:10px;opacity:.75;color:var(--vscode-descriptionForeground,var(--vscode-foreground));max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.swarm-lane-pipeline{display:flex;align-items:center;gap:4px;flex-wrap:wrap;min-width:0}
.swarm-stage-node{display:inline-flex;align-items:center;gap:5px;padding:4px 9px;border-radius:7px;font-size:11px;font-weight:600;border:1px solid rgba(127,127,127,.24);background:rgba(127,127,127,.07);color:var(--vscode-foreground);white-space:nowrap;line-height:1.25}
.swarm-stage-node.is-active{border-color:var(--vscode-charts-blue,#3794ff);background:rgba(55,148,255,.16)}
.swarm-stage-node.is-passed{border-color:rgba(115,201,145,.52);background:rgba(115,201,145,.12)}
.swarm-stage-node.is-failed{border-color:rgba(244,135,113,.62);background:rgba(244,135,113,.14)}
.swarm-stage-node.is-blocked,.swarm-stage-node.is-waiting{border-color:rgba(204,167,0,.55);background:rgba(204,167,0,.13)}
.swarm-stage-node.is-idle{border-style:dashed;opacity:.55;font-weight:500}
.swarm-stage-icon{width:11px;height:11px;display:inline-flex;align-items:center;justify-content:center;flex-shrink:0}
.swarm-stage-icon.is-passed{color:var(--vscode-testing-iconPassed,#73c991)}
.swarm-stage-icon.is-failed{color:var(--vscode-errorForeground,#f48771)}
.swarm-stage-icon.is-blocked,.swarm-stage-icon.is-waiting{color:var(--vscode-editorWarning-foreground,#cca700)}
.swarm-stage-spinner{width:10px;height:10px;border-radius:50%;flex-shrink:0;border:2px solid rgba(55,148,255,.28);border-top-color:var(--vscode-charts-blue,#60b0ff);transform-origin:center;animation:crucibleSpin .75s linear infinite}
.swarm-stage-count{font-size:10px;font-weight:600;opacity:.8;font-variant-numeric:tabular-nums}
.swarm-edge-svg{width:22px;height:12px;flex-shrink:0;display:block;overflow:visible}
.swarm-edge-line{stroke:rgba(127,127,127,.45);stroke-width:1.6;fill:none}
.swarm-edge-head{fill:rgba(127,127,127,.55)}
.swarm-edge-svg.is-done .swarm-edge-line{stroke:var(--vscode-testing-iconPassed,#73c991)}
.swarm-edge-svg.is-done .swarm-edge-head{fill:var(--vscode-testing-iconPassed,#73c991)}
.swarm-edge-svg.is-active .swarm-edge-line{stroke:var(--vscode-charts-blue,#3794ff);stroke-width:1.8}
.swarm-edge-svg.is-active .swarm-edge-head{fill:var(--vscode-charts-blue,#3794ff)}
.swarm-edge-svg.is-failed .swarm-edge-line{stroke:var(--vscode-errorForeground,#f48771)}
.swarm-edge-svg.is-failed .swarm-edge-head{fill:var(--vscode-errorForeground,#f48771)}
.swarm-edge-svg.is-rework .swarm-edge-line{stroke:var(--vscode-editorWarning-foreground,#cca700);stroke-width:1.8;stroke-dasharray:4 3}
.swarm-edge-svg.is-rework .swarm-edge-head{fill:var(--vscode-editorWarning-foreground,#cca700)}
.swarm-edge-svg.is-idle .swarm-edge-line{stroke-dasharray:3 3;opacity:.55}
.swarm-edge-svg.is-idle .swarm-edge-head{opacity:.55}
.swarm-table-shell{position:relative;min-width:0;max-width:100%}
.swarm-table-shell::before,.swarm-table-shell::after{content:'';position:absolute;top:1px;bottom:1px;width:24px;pointer-events:none;opacity:0;transition:opacity .15s ease;z-index:2;border-radius:0 8px 8px 0}
.swarm-table-shell::before{left:1px;border-radius:8px 0 0 8px;background:linear-gradient(to right,var(--vscode-editor-background,#1e1e1e),transparent)}
.swarm-table-shell::after{right:1px;background:linear-gradient(to left,var(--vscode-editor-background,#1e1e1e),transparent)}
.swarm-table-shell.has-overflow-left::before{opacity:.92}
.swarm-table-shell.has-overflow-right::after{opacity:.92}
.swarm-scroll-hint{font-size:9.5px;opacity:.72;padding:1px 6px;border-radius:999px;border:1px solid rgba(127,127,127,.28);background:rgba(127,127,127,.08);white-space:nowrap}
.swarm-scroll-hint[hidden]{display:none}
.swarm-table-caption-wrap{display:inline-flex;align-items:center;gap:6px;min-width:0;flex-wrap:wrap}
.swarm-table-wrap{max-width:100%;overflow-x:auto;overflow-y:visible;border:1px solid var(--vscode-panel-border);border-radius:9px;background:var(--vscode-editor-background)}
.swarm-table{border-collapse:collapse;width:100%;font-size:11px;font-variant-numeric:tabular-nums}
.swarm-table th,.swarm-table td{padding:3px 8px;border-bottom:1px solid rgba(127,127,127,.18);text-align:left;white-space:nowrap}
.swarm-table tbody tr:hover td:not(.swarm-group-key-cell){background:rgba(127,127,127,.08)}
.swarm-table th.num,.swarm-table td.num{text-align:right}
.swarm-table thead th{position:sticky;top:0;background:var(--vscode-editorWidget-background,var(--vscode-sideBar-background,#252526));font-weight:600;opacity:.92;border-bottom:1px solid var(--vscode-panel-border)}
.swarm-table tbody tr:last-child td{border-bottom:none}
.swarm-proc-tag{display:inline-flex;align-items:center;padding:1px 6px;border-radius:5px;font-size:10px;font-weight:600;background:rgba(127,127,127,.14);border:1px solid rgba(127,127,127,.26);color:var(--vscode-foreground)}
.swarm-status-pill{display:inline-flex;align-items:center;padding:0 6px;border-radius:999px;font-size:9.5px;font-weight:700;letter-spacing:.02em;border:1px solid var(--vscode-panel-border);background:rgba(127,127,127,.12)}
.swarm-status-pill.is-running{background:rgba(55,148,255,.18);border-color:rgba(55,148,255,.6);color:var(--vscode-charts-blue,#3794ff)}
.swarm-status-pill.is-passed{background:rgba(115,201,145,.15);border-color:rgba(115,201,145,.55);color:var(--vscode-testing-iconPassed,#73c991)}
.swarm-status-pill.is-failed{background:rgba(244,135,113,.16);border-color:rgba(244,135,113,.55);color:var(--vscode-errorForeground,#f48771)}
.swarm-status-pill.is-blocked{background:rgba(204,167,0,.16);border-color:rgba(204,167,0,.55);color:var(--vscode-editorWarning-foreground,#cca700)}
.swarm-log-section{display:flex;flex-direction:column;gap:5px;min-width:0;margin-top:2px}
.swarm-log-section[hidden]{display:none}
.swarm-sub-section{display:flex;flex-direction:column;gap:5px;min-width:0;margin-top:2px}
.swarm-sub-section[hidden]{display:none}
.swarm-sub-wrap{border:1px solid var(--vscode-panel-border);border-radius:9px;background:var(--vscode-editor-background);min-width:0;overflow-x:auto}
.swarm-sub-wrap[hidden]{display:none}
.swarm-log-toolbar{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;min-width:0}
.swarm-log-toggle{display:inline-flex;align-items:center;gap:5px;border:none;background:transparent;padding:2px 4px;border-radius:5px;cursor:pointer;color:var(--vscode-foreground);font-family:var(--vscode-font-family);font-size:10.5px;font-weight:600;opacity:.88}
.swarm-log-toggle:hover,.swarm-log-toggle:focus-visible{opacity:1;background:rgba(127,127,127,.14)}
.swarm-log-count{font-weight:500;opacity:.7;font-variant-numeric:tabular-nums}
.swarm-log-wrap{max-height:180px;overflow-y:auto;overflow-x:hidden;border:1px solid var(--vscode-panel-border);border-radius:10px;background:var(--vscode-editor-background);min-width:0}
.swarm-log-wrap.is-compact{max-height:none;overflow:hidden;cursor:pointer;transition:border-color .15s ease,background .15s ease}
.swarm-log-wrap.is-compact:hover{border-color:rgba(55,148,255,.45);background:rgba(55,148,255,.04)}
.swarm-log-wrap[hidden]{display:none}
.swarm-log-list{display:flex;flex-direction:column;list-style:none;margin:0;padding:0}
.swarm-log-item{display:flex;align-items:flex-start;gap:7px;padding:4px 8px;border-bottom:1px solid rgba(127,127,127,.14);border-left:3px solid transparent;min-width:0;font-size:10.5px;line-height:1.3}
.swarm-log-item.is-compact-preview{align-items:center;padding:5px 9px;border-bottom:none}
.swarm-log-item.is-compact-preview .swarm-log-main{flex-direction:row;align-items:center;gap:6px;overflow:hidden}
.swarm-log-item.is-compact-preview .swarm-log-head{flex-wrap:nowrap;overflow:hidden;flex:1;min-width:0}
.swarm-log-item.is-compact-preview .swarm-log-title{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0}
.swarm-log-more-pill{font-size:9.5px;font-weight:600;padding:1px 7px;border-radius:999px;border:1px solid rgba(127,127,127,.28);background:rgba(127,127,127,.1);color:var(--vscode-descriptionForeground,var(--vscode-foreground));white-space:nowrap;flex-shrink:0}
.swarm-log-wrap.is-compact:hover .swarm-log-more-pill{border-color:rgba(55,148,255,.45);color:var(--vscode-textLink-foreground,#60b0ff)}
.swarm-log-item:last-child{border-bottom:none}
.swarm-log-item.is-decision{background:rgba(127,127,127,.03);border-left-color:rgba(55,148,255,.55)}
.swarm-log-item.is-warn{border-left-color:var(--vscode-editorWarning-foreground,#cca700)}
.swarm-log-item.is-error{border-left-color:var(--vscode-errorForeground,#f48771)}
.swarm-log-item.is-success{border-left-color:var(--vscode-testing-iconPassed,#73c991)}
.swarm-log-item:hover{background:rgba(127,127,127,.07)}
.swarm-log-time{font-size:10px;opacity:.68;font-variant-numeric:tabular-nums;white-space:nowrap;flex-shrink:0;padding-top:1px}
.swarm-log-actor{display:inline-flex;align-items:center;justify-content:center;min-width:18px;height:18px;padding:0 4px;border-radius:5px;font-size:9.5px;font-weight:700;background:rgba(127,127,127,.18);border:1px solid rgba(127,127,127,.28);flex-shrink:0}
.swarm-log-actor.is-h{background:rgba(177,128,215,.2);border-color:rgba(177,128,215,.5)}
.swarm-log-actor.is-o{background:rgba(115,201,145,.16);border-color:rgba(115,201,145,.45)}
.swarm-log-actor.is-q{background:rgba(204,167,0,.16);border-color:rgba(204,167,0,.45)}
.swarm-log-actor.is-a{background:rgba(55,148,255,.16);border-color:rgba(55,148,255,.45)}
.swarm-log-main{flex:1;min-width:0;display:flex;flex-direction:column;gap:2px}
.swarm-log-head{display:flex;align-items:center;gap:5px;flex-wrap:wrap;min-width:0}
.swarm-log-title{font-weight:600;overflow-wrap:anywhere;word-break:break-word}
.swarm-log-wo{font-family:var(--vscode-editor-font-family,monospace);font-size:10px;padding:0 4px;border-radius:4px;background:rgba(127,127,127,.12);opacity:.86;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.swarm-log-dur{font-size:10px;opacity:.7;font-variant-numeric:tabular-nums;white-space:nowrap}
.swarm-log-detail{font-size:10.5px;color:var(--vscode-descriptionForeground,var(--vscode-foreground));opacity:.85;overflow-wrap:anywhere;word-break:break-word}
.swarm-log-empty{padding:10px 12px;font-size:10.5px;opacity:.7;text-align:center}
@media (max-width:480px){.swarm-title-wrap{flex:1 1 100%}.swarm-flow-board{padding:7px}.swarm-lane{padding:6px 8px}.swarm-lane-pipeline{gap:3px}.swarm-stage-node{padding:3px 5px;font-size:9.5px;gap:3px}.swarm-edge-svg{width:12px}.swarm-table th,.swarm-table td{padding:3px 6px;font-size:10.5px}.swarm-log-item{flex-wrap:wrap;gap:4px 6px}.swarm-log-main{flex:1 1 100%;order:3}}
.mmd-node-divider{stroke:var(--vscode-panel-border,#454545);stroke-width:1}
.mmd-node-label,.mmd-member-text{fill:var(--vscode-editor-foreground,var(--vscode-foreground));font-size:13px}
.mmd-member-text{font-family:var(--vscode-editor-font-family,monospace);font-size:11.5px}
.mmd-subgraph{fill:rgba(127,127,127,.07);stroke:var(--vscode-panel-border,#454545);stroke-width:1.2;stroke-dasharray:4 3}
.mmd-subgraph-title{fill:var(--vscode-editor-foreground,var(--vscode-foreground));font-size:11.5px;font-weight:600}
.mmd-edge{fill:none;stroke:var(--vscode-editor-foreground,var(--vscode-foreground));stroke-width:1.4;opacity:.85}
.mmd-edge-dotted{stroke-dasharray:4 3}
.mmd-edge-thick{stroke-width:2.4}
.mmd-arrow-fill{fill:var(--vscode-editor-foreground,var(--vscode-foreground));stroke:var(--vscode-editor-foreground,var(--vscode-foreground));stroke-width:1;opacity:.9}
.mmd-arrow-open{fill:none;stroke:var(--vscode-editor-foreground,var(--vscode-foreground));stroke-width:1.5;opacity:.9}
.mmd-arrow-hollow{fill:var(--vscode-editor-background,#1e1e1e);stroke:var(--vscode-editor-foreground,var(--vscode-foreground));stroke-width:1.4}
.mmd-edge-label-bg{fill:var(--vscode-editor-background,#1e1e1e);stroke:var(--vscode-panel-border,#454545);stroke-width:.8}
.mmd-edge-label{fill:var(--vscode-editor-foreground,var(--vscode-foreground));font-size:11px}
.mmd-lifeline{stroke:var(--vscode-panel-border,#454545);stroke-width:1.2;stroke-dasharray:4 4}
.mmd-note{fill:var(--vscode-editorWidget-background,var(--vscode-sideBar-background,#252526));stroke:var(--vscode-editorWarning-foreground,#cca700);stroke-width:1.2}
.mmd-frame{fill:rgba(127,127,127,.05);stroke:var(--vscode-panel-border,#454545);stroke-width:1.2}
.mmd-frame-tab{fill:var(--vscode-editorWidget-background,var(--vscode-sideBar-background,#252526));stroke:var(--vscode-panel-border,#454545);stroke-width:1}
.mmd-frame-label{fill:var(--vscode-textLink-foreground,#3794ff);font-size:11px;font-weight:600}
.mmd-state-start{fill:var(--vscode-textLink-foreground,#3794ff);stroke:var(--vscode-textLink-foreground,#3794ff);stroke-width:1.5}
.mmd-state-end-outer{fill:var(--vscode-editor-background,#1e1e1e);stroke:var(--vscode-textLink-foreground,#3794ff);stroke-width:1.8}
.mmd-state-end-inner{fill:var(--vscode-textLink-foreground,#3794ff)}
.table-wrap{max-width:100%;overflow-x:auto;margin:10px 0;border:none;border-radius:0}
.msg table{border-collapse:collapse;width:100%;margin:0;font-size:12.5px;line-height:1.55}
.msg th,.msg td{border:none;border-bottom:1px solid var(--vscode-panel-border);padding:7px 10px;text-align:left;vertical-align:top;max-width:260px;overflow-wrap:anywhere;word-break:break-word}
.msg thead th{background:transparent;font-weight:600;opacity:.82;border-bottom-width:1px}
.msg blockquote{margin:6px 0;padding-left:8px;border-left:2px solid var(--vscode-panel-border);opacity:.88}
.msg a:not(.att-pill){color:var(--vscode-textLink-foreground);text-decoration:underline;cursor:pointer;overflow-wrap:anywhere;word-break:break-word}
.msg a.file-link:not(.att-pill){text-decoration:none;display:inline-flex;align-items:baseline;gap:4px;padding:0 3px;border-radius:4px;max-width:100%;transition:background .15s ease}
.msg a.file-link:not(.att-pill):hover,.msg a.file-link:not(.att-pill):focus-visible{text-decoration:underline;background:rgba(55,148,255,.1)}
.msg a.file-link code,.msg a.file-link-code code{color:inherit;text-decoration:inherit;background:transparent;padding:0}
${buildFileExtBadgeCss()}
.msg a.file-link[data-kind="video"]:not(.att-pill)::before{content:"🎬 ";text-decoration:none;display:inline-block}
.msg a.file-link[data-kind="image"]:not(.att-pill)::before{content:"🖼 ";text-decoration:none;display:inline-block}
.msg-suggested-actions{display:flex;flex-wrap:wrap;gap:6px;margin-top:8px}
.suggested-cmd-btn{display:inline-flex;align-items:center;gap:4px;max-width:100%;padding:3px 9px;border-radius:4px;border:1px solid var(--vscode-panel-border);background:var(--vscode-button-secondaryBackground,rgba(127,127,127,.18));color:var(--vscode-button-secondaryForeground,var(--vscode-foreground));font-family:var(--vscode-editor-font-family,var(--vscode-font-family));font-size:11px;font-weight:500;line-height:1.4;cursor:pointer;overflow-wrap:anywhere;word-break:break-word;text-align:left;transition:background .15s ease,border-color .15s ease,opacity .15s ease}
.suggested-cmd-btn:hover:not(:disabled){background:var(--vscode-button-secondaryHoverBackground,rgba(127,127,127,.28));border-color:var(--vscode-focusBorder,#3794ff)}
.suggested-cmd-btn:focus-visible:not(:disabled){outline:1px solid var(--vscode-focusBorder,#3794ff);outline-offset:1px}
.suggested-cmd-btn.is-destructive{color:var(--vscode-errorForeground,#f48771);border-color:var(--vscode-inputValidation-errorBorder,rgba(244,135,113,.45));background:var(--vscode-inputValidation-errorBackground,rgba(190,17,0,.16))}
.suggested-cmd-btn.is-destructive:hover:not(:disabled){background:rgba(190,17,0,.28);border-color:var(--vscode-errorForeground,#f48771)}
.suggested-cmd-btn:disabled{opacity:.48;cursor:not-allowed}
.msg-task-guard-actions{display:flex;flex-wrap:wrap;gap:6px;margin-top:8px;order:1}
.task-guard-btn{display:inline-flex;align-items:center;gap:4px;max-width:100%;padding:3px 9px;border-radius:4px;border:1px solid var(--vscode-panel-border);background:var(--vscode-button-secondaryBackground,rgba(127,127,127,.18));color:var(--vscode-button-secondaryForeground,var(--vscode-foreground));font-family:var(--vscode-font-family);font-size:11px;font-weight:500;line-height:1.4;cursor:pointer;overflow-wrap:anywhere;word-break:break-word;text-align:left;transition:background .15s ease,border-color .15s ease,opacity .15s ease}
.task-guard-btn:hover:not(:disabled){background:var(--vscode-button-secondaryHoverBackground,rgba(127,127,127,.28));border-color:var(--vscode-focusBorder,#3794ff)}
.task-guard-btn:focus-visible:not(:disabled){outline:1px solid var(--vscode-focusBorder,#3794ff);outline-offset:1px}
.task-guard-btn.is-adopt{border-color:var(--vscode-editorWarning-foreground,#cca700);background:rgba(204,167,0,.12)}
.task-guard-btn.is-adopt:hover:not(:disabled){background:rgba(204,167,0,.22)}
.task-guard-btn:disabled{opacity:.48;cursor:not-allowed}
.errbox{margin-top:6px;padding:6px 8px;border-radius:4px;background:var(--vscode-inputValidation-errorBackground,#4b1818);border:1px solid var(--vscode-inputValidation-errorBorder,#be1100);color:var(--vscode-errorForeground,#f48771);white-space:pre-wrap;font-size:12px;overflow-wrap:anywhere;word-break:break-word}
details.steps{margin-top:8px;padding:6px 10px;border-radius:9px;border:1px solid rgba(127,127,127,.18);background:rgba(127,127,127,.05);font-size:11px}
details.steps summary{cursor:pointer;user-select:none;opacity:.88}
#monitor{display:none;margin:6px 0 0;padding:8px 10px;border-radius:10px;border:1px solid rgba(127,127,127,.16);background:rgba(127,127,127,.05);font-size:12px;flex-direction:column;gap:6px;transition:border-color .18s ease,background .18s ease}
#monitor.active{display:flex}
.mon-top{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:4px 8px;min-width:0}
.mon-op{display:flex;align-items:center;gap:7px;min-width:0;flex:1 1 130px;font-weight:500}
.mon-dot{width:7px;height:7px;border-radius:50%;flex-shrink:0;background:var(--vscode-charts-blue,#3794ff);opacity:.85}
.mon-dot.quiet{width:7px;height:7px;background:var(--vscode-editorWarning-foreground,#cca700);opacity:1}
.mon-badge{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.mon-times{display:flex;align-items:center;gap:5px;flex-wrap:wrap;font-size:10.5px;font-variant-numeric:tabular-nums;opacity:.9}
.mon-chip{padding:2px 7px;border-radius:999px;background:rgba(127,127,127,.1);border:1px solid rgba(127,127,127,.2);color:var(--vscode-descriptionForeground,var(--vscode-foreground));white-space:nowrap}
.mon-heart{display:flex;align-items:baseline;justify-content:space-between;gap:6px;flex-wrap:wrap;font-size:11px;line-height:1.4;padding:5px 8px;border-radius:7px;background:rgba(127,127,127,.07)}
.mon-heart.observed{background:rgba(78,201,176,.08);color:var(--vscode-charts-green,var(--vscode-terminal-ansiGreen,#4ec9b0))}
.mon-heart.quiet{background:rgba(204,167,0,.08);color:var(--vscode-editorWarning-foreground,#cca700)}
.mon-heart-text{min-width:0;overflow-wrap:anywhere;word-break:break-word;flex:1}
.mon-link{color:var(--vscode-textLink-foreground);text-decoration:underline;white-space:nowrap;font-size:11px;flex-shrink:0;cursor:pointer}
.mon-summary-row{display:flex;align-items:center;justify-content:space-between;gap:6px;min-width:0;padding-top:6px;border-top:1px solid rgba(127,127,127,.14)}
.mon-latest{flex:1;min-width:0;font-size:11px;opacity:.78;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.mon-toggle{background:rgba(127,127,127,.08);color:var(--vscode-textLink-foreground,#3794ff);border:1px solid rgba(127,127,127,.22);border-radius:6px;padding:2px 8px;font-size:10.5px;font-weight:500;cursor:pointer;white-space:nowrap;flex-shrink:0;transition:background .15s ease,border-color .15s ease}
.mon-toggle:hover{background:rgba(55,148,255,.14);border-color:rgba(55,148,255,.45)}
.mon-history-wrap{padding-top:2px}
${ACTIVITY_TREE_CSS}
.project-workers{max-height:25vh;overflow:auto;overflow-wrap:anywhere}
.project-workers .worker-info{flex:1 1 190px;min-width:0}
.project-workers details{margin-top:3px}
.project-workers summary{cursor:pointer;color:var(--vscode-textLink-foreground)}
.project-workers .worker-status{color:var(--vscode-editorWarning-foreground,#cca700)}
.restore-prompt[hidden]{display:none}
.restore-prompt{display:flex;flex-wrap:wrap;gap:6px 12px;align-items:center;justify-content:space-between;border-left:3px solid var(--vscode-editorWarning-foreground,#cca700);padding:7px 10px;margin-bottom:8px;background:var(--vscode-textBlockQuote-background);font-size:12px}
.restore-prompt .wt-btn{white-space:normal;font-size:12px;padding:5px 10px}
.composer{position:relative;flex-shrink:0;padding:8px 14px 12px;border-top:none;background:var(--vscode-editor-background,var(--vscode-sideBar-background))}
.comp-card{display:flex;flex-direction:column;gap:6px;padding:10px 12px 8px;border-radius:12px;background:var(--vscode-input-background);border:1px solid var(--vscode-input-border,var(--vscode-panel-border));box-shadow:0 4px 16px rgba(0,0,0,.22);transition:border-color .15s ease,box-shadow .15s ease}
.comp-card:focus-within{border-color:var(--vscode-focusBorder,#3794ff);box-shadow:0 0 0 1px rgba(55,148,255,.5),0 6px 20px rgba(0,0,0,.28)}
.attach-bar{display:none;flex-wrap:wrap;gap:6px}
.attach-bar.has-items{display:flex}
.chip{display:inline-flex;align-items:center;gap:4px;font-size:11px;padding:2px 6px;border-radius:999px;background:var(--vscode-badge-background);color:var(--vscode-badge-foreground);max-width:100%}
.chip span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:180px}
.chip-rm{background:none;border:none;color:inherit;cursor:pointer;padding:0 2px;font-size:12px;line-height:1;opacity:.8}
.chip-rm:hover{opacity:1}
.att-preview-card{position:relative;display:inline-flex;flex-direction:column;gap:2px;max-width:100%;width:56px;padding:3px;border-radius:8px;border:1px solid var(--vscode-panel-border);background:var(--vscode-editor-background);font-size:10px}
.att-thumb-btn{position:relative;width:100%;height:48px;background:rgba(0,0,0,.18);border-radius:5px;overflow:hidden}
.att-thumb-img,.att-video-thumb{width:100%;height:100%;max-width:100%;max-height:48px;object-fit:cover;display:block;border-radius:5px}
.att-video-badge{position:absolute;right:3px;bottom:3px;padding:0 4px;border-radius:999px;font-size:8px;line-height:1.25;background:rgba(0,0,0,.72);color:#fff;pointer-events:none}
.att-preview-footer{display:flex;align-items:center;justify-content:space-between;gap:2px;min-width:0}
.att-preview-name{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:9.5px;opacity:.8}
.att-preview-card .chip-rm{position:absolute;top:-5px;right:-5px;width:16px;height:16px;padding:0;border-radius:50%;display:inline-flex;align-items:center;justify-content:center;font-size:11px;line-height:1;background:var(--vscode-editorWidget-background,var(--vscode-editor-background));border:1px solid var(--vscode-panel-border);color:var(--vscode-foreground);opacity:.9;box-shadow:0 1px 4px rgba(0,0,0,.35)}
.att-preview-card .chip-rm:hover{opacity:1;border-color:var(--vscode-errorForeground,#f48771);color:var(--vscode-errorForeground,#f48771)}
.comp-card textarea{width:100%;line-height:1.45;resize:none;overflow-y:hidden;background:transparent;color:var(--vscode-input-foreground);border:none;outline:none;padding:2px 0;font-family:var(--vscode-font-family);font-size:var(--vscode-font-size)}
.comp-actions{display:flex;justify-content:space-between;align-items:center;font-size:11px;gap:6px;min-width:0}
.comp-left{display:flex;align-items:center;gap:4px;min-width:0;flex:1}
.comp-right{display:flex;align-items:center;gap:4px;flex-shrink:0}
.comp-attach-btn{width:26px;height:26px;min-width:26px;padding:0;border-radius:6px;display:inline-flex;align-items:center;justify-content:center;font-size:15px;font-weight:500}
.model-picker-btn{display:inline-grid;grid-template-columns:minmax(0,1fr) auto;align-items:center;text-align:left;gap:1px 4px;max-width:190px;min-width:0;padding:3px 7px;border-radius:6px;font-size:11px;font-weight:500;color:var(--vscode-descriptionForeground,var(--vscode-foreground))}
.model-picker-btn[aria-expanded="true"]{background:var(--vscode-toolbar-hoverBackground,rgba(127,127,127,.16));border-color:var(--vscode-panel-border);color:var(--vscode-foreground)}
#modelPickerLabel{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.model-picker-caret{grid-column:2;grid-row:1/3;font-size:9px;opacity:.75}
#sendBtn,#stopBtn{width:30px;height:30px;min-width:30px;min-height:30px;padding:0;border-radius:50%;display:inline-flex;align-items:center;justify-content:center;font-size:13px;line-height:1}
.hint{font-size:10px;opacity:.55;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.model-popover{position:absolute;bottom:calc(100% + 4px);left:10px;right:10px;max-width:340px;z-index:25;display:flex;flex-direction:column;overflow:hidden;background:var(--vscode-editorWidget-background,var(--vscode-editor-background));border:1px solid var(--vscode-panel-border);border-radius:10px;box-shadow:0 8px 24px rgba(0,0,0,.42)}
.model-popover-head{padding:7px 12px 5px;font-size:10.5px;font-weight:600;letter-spacing:.03em;opacity:.7;border-bottom:1px solid var(--vscode-panel-border)}
.model-popover-list{display:flex;flex-direction:column;gap:2px;padding:4px;max-height:min(360px,55vh);overflow-y:auto}
.model-row{display:flex;flex-direction:column;border-radius:6px}
.model-row.is-selected{background:var(--vscode-list-activeSelectionBackground,rgba(55,148,255,.22));color:var(--vscode-list-activeSelectionForeground,var(--vscode-foreground))}
.model-opt{display:flex;align-items:center;justify-content:space-between;gap:8px;width:100%;text-align:left;padding:6px 8px;border:none;border-radius:6px;background:transparent;color:var(--vscode-foreground);font-family:var(--vscode-font-family);font-size:11.5px;line-height:1.35;cursor:pointer}
.model-row.is-selected > .model-opt{color:inherit;font-weight:600}
.model-opt:hover,.model-opt:focus-visible{background:var(--vscode-list-hoverBackground,rgba(127,127,127,.16));outline:none}
.model-opt[aria-selected="true"]{background:var(--vscode-list-activeSelectionBackground,rgba(55,148,255,.22));color:var(--vscode-list-activeSelectionForeground,var(--vscode-foreground));font-weight:600}
.model-row.is-selected > .model-opt[aria-selected="true"]{background:transparent}
.model-opt-main{display:inline-flex;align-items:center;gap:6px;min-width:0;flex:1}
.model-opt-label{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.model-opt-badge{flex-shrink:0;padding:0 5px;border-radius:4px;font-size:9.5px;font-weight:600;line-height:1.4;background:rgba(55,148,255,.16);border:1px solid rgba(55,148,255,.35);color:var(--vscode-textLink-foreground,#3794ff)}
.model-opt-badge.is-notice{background:rgba(204,167,0,.16);border-color:rgba(204,167,0,.45);color:var(--vscode-editorWarning-foreground,#cca700)}
.model-opt-dot{width:6px;height:6px;border-radius:50%;flex-shrink:0;background:transparent}
.model-row.is-selected .model-opt-dot,.model-opt[aria-selected="true"] .model-opt-dot{background:var(--vscode-textLink-foreground,#3794ff)}
.model-efforts{display:flex;flex-wrap:wrap;gap:4px;padding:0 8px 6px}
.model-effort-btn{border:1px solid var(--vscode-panel-border);border-radius:4px;padding:1px 7px;background:transparent;color:var(--vscode-descriptionForeground,var(--vscode-foreground));font-family:var(--vscode-font-family);font-size:10px;font-weight:500;line-height:1.45;cursor:pointer}
.model-effort-btn:hover,.model-effort-btn:focus-visible{background:var(--vscode-list-hoverBackground,rgba(127,127,127,.16));color:var(--vscode-foreground);outline:none}
.model-effort-btn.is-selected,.model-effort-btn[aria-selected="true"]{background:var(--vscode-button-background);border-color:transparent;color:var(--vscode-button-foreground);font-weight:600}
.model-popover-usage{display:flex;align-items:center;justify-content:space-between;width:100%;text-align:left;padding:8px 12px;border:none;border-top:1px solid var(--vscode-panel-border);background:transparent;color:var(--vscode-descriptionForeground,var(--vscode-foreground));font-family:var(--vscode-font-family);font-size:11px;line-height:1.35;cursor:pointer}
.model-popover-usage:hover,.model-popover-usage:focus-visible{background:var(--vscode-list-hoverBackground,rgba(127,127,127,.16));color:var(--vscode-foreground);outline:none}
.slash-menu{display:none;position:absolute;bottom:100%;left:8px;right:8px;margin-bottom:4px;max-height:220px;overflow-y:auto;border-radius:6px;border:1px solid var(--vscode-panel-border);background:var(--vscode-editorWidget-background,var(--vscode-editor-background));box-shadow:0 4px 12px rgba(0,0,0,.35);z-index:20}
.slash-menu.open{display:block}
.slash-item{display:flex;justify-content:space-between;gap:8px;padding:6px 9px;cursor:pointer;font-size:12px;align-items:center}
.slash-item:hover,.slash-item.sel{background:var(--vscode-list-activeSelectionBackground);color:var(--vscode-list-activeSelectionForeground)}
.slash-cmd{font-weight:600;white-space:nowrap}
.slash-desc{opacity:.78;font-size:11px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
#dropOverlay{display:none;position:fixed;inset:0;z-index:50;background:rgba(20,40,70,.72);border:2px dashed var(--vscode-focusBorder,#3794ff);align-items:center;justify-content:center;font-size:14px;font-weight:600;color:#fff;pointer-events:none}
#dropOverlay.active{display:flex}
@media (max-width:440px){.hint{display:none}}
@media (max-width:340px){
  .topbar{padding:5px 6px}
  .topbar-row{gap:4px}
  .model-select{max-width:100%;flex:1 1 140px}
  .chat-sidebar{padding:6px}
  .sidebar-toggle-label{display:none}
  #timeline{padding:10px 10px;gap:10px}
  #monitor{margin:6px 0 0;padding:6px 7px}
  .composer{padding:6px 8px 8px}
  .model-popover{left:6px;right:6px;max-width:none}
  .model-picker-btn{max-width:140px}
  .msg{padding:8px 9px}
  .msg.user{max-width:94%;padding:8px 10px}
  .msg.assistant{max-width:98%;padding:9px 10px}
  .md-img-thumb,.msg-att-img,.msg-video-player{max-height:180px}
  .att-preview-card{width:52px}
  .hint{display:none}
}
</style>
</head>
<body>
<div id="dropOverlay">Drop files here to attach</div>
<div class="app-shell" id="appShell">
  <aside class="chat-sidebar" id="chatSidebar" aria-label="Chat history">
    <div class="sidebar-header">
      <div class="sidebar-title-wrap">
        <span class="sidebar-title">Crucible</span>
        <span class="count-badge sidebar-count-badge sr-only" id="sessionCountBadge">0</span>
      </div>
      <div class="sidebar-header-actions">
        <button type="button" class="btn btn-icon sidebar-close-btn" id="sidebarCloseBtn" title="Close history sidebar" aria-label="Close history sidebar"><svg class="sidebar-toggle-icon" viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><rect x="2" y="2.75" width="12" height="10.5" rx="2" fill="none" stroke="currentColor" stroke-width="1.35"/><line x1="6" y1="3.2" x2="6" y2="12.8" stroke="currentColor" stroke-width="1.35"/></svg></button>
      </div>
    </div>
    <button type="button" class="btn sidebar-new-btn" id="newBtn" title="Start a new chat" aria-label="New chat">+ New chat</button>
    <div class="session-search-row" id="sessionSearchRow">
      <input type="search" id="sessionSearch" class="session-search-input" placeholder="Search titles and messages..." aria-label="Search chats" autocomplete="off" spellcheck="false" />
      <button type="button" class="btn session-search-clear" id="sessionSearchClear" aria-label="Clear search" title="Clear search" hidden>×</button>
    </div>
    <div class="session-panel-meta" id="sessionPanelMeta" title="Shows chat counts. Open a chat’s execution flow for task counts."></div>
    <ul class="session-list" id="sessionList"></ul>
    <div class="session-empty" id="sessionEmpty" hidden>
      <p class="session-empty-text" id="sessionEmptyText"></p>
      <button type="button" class="btn" id="sessionEmptyClearBtn">Clear search</button>
    </div>
    <button type="button" class="sidebar-new-btn cockpit-btn" id="openFlowPanelBtn" title="Open the cockpit in the editor" aria-label="Open the cockpit in the editor">
      <svg width="19" height="19" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path d="M2 15a8 8 0 1 1 16 0H2Z M10 12l4-5 M4 10h2 M10 4v2 M14 10h2"/><circle cx="10" cy="12" r="1"/></svg>
      <span class="cockpit-label">Cockpit</span><span class="orch-dot is-queued" id="openFlowPanelDot" aria-hidden="true"></span>
    </button>
  </aside>
  <div class="sidebar-resizer" id="sidebarResizer" role="separator" aria-orientation="vertical" aria-label="Resize history sidebar" aria-controls="chatSidebar" aria-valuemin="180" aria-valuemax="480" aria-valuenow="244" tabindex="0" title="Drag to resize history sidebar. Double-click to reset."></div>
  <div class="sidebar-backdrop" id="sidebarBackdrop" hidden></div>
  <div class="chat-main" id="chatMain">
    <header class="topbar">
      <div class="topbar-row">
        <span class="topbar-brand" id="topbarBrand" hidden>Crucible</span>
        <button type="button" class="btn sidebar-toggle-btn" id="sidebarToggleBtn" aria-controls="chatSidebar" aria-expanded="true" title="Toggle history sidebar" aria-label="Toggle history sidebar" hidden><svg class="sidebar-toggle-icon" viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><rect x="2" y="2.75" width="12" height="10.5" rx="2" fill="none" stroke="currentColor" stroke-width="1.35"/><line x1="6" y1="3.2" x2="6" y2="12.8" stroke="currentColor" stroke-width="1.35"/></svg><span class="sidebar-toggle-label sr-only">History</span><span class="sidebar-toggle-badges" id="sidebarToggleBadges" hidden></span></button>
        <div class="current-session">
          <span class="session-live-dot" id="currentSessionRunning" hidden aria-label="Running" title="Running"></span>
          <span class="current-session-title" id="currentSessionTitle" title="">Loading...</span>
        </div>
        <div class="topbar-actions">
          <button type="button" class="btn" id="pdmAnswer" title="Respond to the PdM decision request" hidden>Respond</button>
          <button type="button" class="btn btn-icon" id="topbarNewBtn" title="Start a new chat" aria-label="New chat">+</button>
        </div>
      </div>
      <button type="button" class="orch-topbar-badge" id="orchTopbarBadge" hidden title="Show execution flow and statistics">
        <span class="orch-dot" id="orchTopbarDot" aria-hidden="true"></span>
        <span class="orch-topbar-text" id="orchTopbarText"></span>
      </button>
      <div class="wt-bar" id="wtBar" hidden aria-label="Chat worktree actions">
        <span class="wt-badge" id="wtBadge"></span>
        <div class="wt-actions">
          <button type="button" class="wt-btn" id="wtRestoreBtn" hidden title="Review local changes and approve stashing, restoration and resuming the merge">Review permissions</button>
          <button type="button" class="wt-btn" id="wtOpenBtn" title="Open this worktree in a new window">Open worktree</button>
          <button type="button" class="wt-btn" id="wtSyncBtn" title="Update this worktree from the latest main">Sync from main</button>
          <button type="button" class="wt-btn is-primary" id="wtMergeBtn" title="Verify, merge into local main and close this chat">Merge into main</button>
        </div>
      </div>
    </header>
    <section id="decisionBox" class="decision-box" aria-label="Pending decisions" hidden></section>
    <main id="timeline" aria-label="Conversation history"></main>
    <button type="button" class="block-comment-trigger" id="blockCommentTrigger" hidden aria-label="Comment on this block" title="Comment on this block">💬</button>
    <button type="button" class="selection-comment-btn" id="selectionCommentBtn" hidden aria-label="Comment on selection" title="Comment on selection">💬 Add comment</button>
    <div id="inlineCommentHost" hidden aria-hidden="true">
      <div class="inline-comment-editor" id="inlineCommentEditor" role="region" aria-label="Comment editor">
        <div class="inline-comment-head">
          <span class="inline-comment-tag" id="inlineCommentTag">💬 Add comment</span>
          <button type="button" class="btn btn-icon inline-comment-close" id="inlineCommentCloseBtn" title="Close (Esc)" aria-label="Close comment editor">×</button>
        </div>
        <div class="inline-comment-quote" id="inlineCommentQuote" hidden></div>
        <textarea class="inline-comment-input" id="inlineCommentInput" rows="2" aria-label="Comment" placeholder="Enter feedback or a question..."></textarea>
        <div class="inline-comment-actions">
          <span class="inline-comment-hint">Enter: Send / Shift+Enter: New line / Esc: Close</span>
          <div class="inline-comment-btns">
            <button type="button" class="btn btn-primary" id="inlineCommentSendBtn">Send</button>
          </div>
        </div>
      </div>
    </div>
    <div id="swarmHost" hidden aria-hidden="true">
      <section class="swarm-summary-card" id="swarmPanel" aria-label="Execution summary" hidden></section>
    </div>
    <div id="monitorHost" hidden aria-hidden="true">
      <section id="monitor" aria-label="Run status">
        <div class="mon-top">
          <div class="mon-op">
            <span class="mon-dot" id="monDot" aria-hidden="true"></span>
            <span class="mon-badge" id="monBadge">Waiting to start...</span>
          </div>
          <div class="mon-times" aria-label="Elapsed time and last update">
            <span class="mon-chip" id="monTimer" title="Time since turn started">Elapsed 00:00</span>
            <span class="mon-chip" id="monQuiet" title="Time since the last observed event">Last update 0s ago</span>
          </div>
        </div>
        <div class="mon-heart" id="monHeart" hidden>
          <span class="mon-heart-text" id="monHeartText"></span>
          <a href="#" class="mon-link file-link" id="monHeartLink" hidden>Open log</a>
        </div>
        <div class="mon-summary-row" id="monSummaryRow" hidden>
          <span class="mon-latest" id="monLatest"></span>
          <button type="button" class="mon-toggle" id="monToggle" aria-expanded="false" aria-controls="monHistoryWrap">History 0 ▸</button>
        </div>
        <div class="mon-history-wrap" id="monHistoryWrap" hidden>
          <ul class="step-list act-tree-root" id="monSteps"></ul>
        </div>
      </section>
    </div>
    <div class="sr-only" id="monLive" role="status" aria-live="polite" aria-atomic="true"></div>
    <div class="composer">
      <section class="project-workers" id="scopeChanges" aria-label="Write scope requests" aria-live="polite" hidden></section>
      <section class="project-workers" id="projectWorkers" aria-label="Project workers" aria-live="polite" hidden></section>
      <div class="restore-prompt" id="restorePrompt" hidden>
        <span>Local changes are blocking the merge. Review the diff before restoring them.</span>
        <button type="button" class="wt-btn is-primary" id="restorePromptBtn">Review diff and resume merge</button>
      </div>
      <div class="slash-menu" id="slashMenu"></div>
      <div class="model-popover" id="modelPopover" role="dialog" aria-label="Choose model" hidden>
        <div class="model-popover-head">Model</div>
        <div class="model-popover-list" id="modelPopoverList" role="listbox" aria-label="Models"></div>
        <button type="button" class="model-popover-usage" id="viewUsageBtn">View cost and usage (/cost)</button>
      </div>
      <div class="ctx-strip" hidden aria-hidden="true">
        <span class="meter" id="ctxMeter" aria-label="Context usage" title="Estimated context usage and handoff threshold. This is a guideline. On the next turn after reaching it, a summary transfers to a new session.">Context 0 tok · Handoff at ${Math.round(DEFAULT_CHAT_AUTO_ROTATE_TOKENS / 1000)}k</span>
      </div>
      <div class="comp-card">
        <div class="attach-bar" id="attachBar"></div>
        <button type="button" id="inputDecision" class="btn" hidden>Review findings and response</button>
        <textarea id="promptInput" rows="1" aria-label="Chat message" placeholder="Ask the PdM, paste an image or type /help ..."></textarea>
        <div class="comp-actions">
          <div class="comp-left">
            <button class="btn btn-icon comp-attach-btn" id="attachBtn" type="button" title="Attach files or images" aria-label="Attach files or images">+</button>
            <button type="button" class="btn model-picker-btn" id="modelPickerBtn" aria-haspopup="listbox" aria-expanded="false" title="PdM model"><span>PdM model</span><span id="modelPickerLabel">Model</span><span class="model-picker-caret" aria-hidden="true">▾</span></button>
            <select id="modelSelect" class="model-select sr-only" aria-label="PdM model" tabindex="-1"></select>
            <span class="hint">Enter: Send / Shift+Enter: New line</span>
          </div>
          <div class="comp-right">
            <button class="btn btn-primary comp-send-btn" id="sendBtn" type="button" aria-label="Send message" title="Send (Enter)">→</button>
            <button class="btn btn-danger comp-stop-btn" id="stopBtn" type="button" aria-label="Stop execution" title="Stop current turn" hidden>■</button>
          </div>
        </div>
      </div>
    </div>
  </div>
</div>
<div class="media-lightbox" id="mediaLightbox" role="dialog" aria-modal="true" aria-labelledby="lightboxTitle" hidden>
  <div class="media-lightbox-backdrop" id="lightboxBackdrop"></div>
  <div class="media-lightbox-dialog">
    <div class="media-lightbox-header">
      <span class="media-lightbox-title" id="lightboxTitle"></span>
      <div class="media-lightbox-actions">
        <button type="button" class="btn" id="lightboxOpenBtn">Open in VS Code or externally</button>
        <button type="button" class="btn btn-icon" id="lightboxCloseBtn" aria-label="Close preview" title="Close">×</button>
      </div>
    </div>
    <div class="media-lightbox-stage" id="lightboxStage">
      <img class="media-lightbox-img" id="lightboxImg" alt="" hidden />
      <video class="media-lightbox-video" id="lightboxVideo" controls autoplay playsinline hidden></video>
      <div class="media-error-fallback" id="lightboxError" hidden>Media preview unavailable. <button type="button" class="btn" id="lightboxErrorOpenBtn">Open externally</button></div>
    </div>
  </div>
</div>
<script nonce="${safeNonce}">
(function(){
  const vscode = acquireVsCodeApi();
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const fmtTok = (n) => n >= 1000 ? (n >= 10000 ? Math.round(n/1000)+'k' : (n/1000).toFixed(1)+'k') : String(n);
  const fmtTime = (sec) => {
    const s = Math.max(0, Math.floor(sec));
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), rem = s % 60;
    return h > 0 ? h + ':' + String(m).padStart(2,'0') + ':' + String(rem).padStart(2,'0') : String(m).padStart(2,'0') + ':' + String(rem).padStart(2,'0');
  };
  const fmtAge = (sec) => {
    const s = Math.max(0, Math.floor(sec));
    return s < 60 ? s + 's ago' : Math.floor(s / 60) + 'm ' + String(s % 60).padStart(2,'0') + 's ago';
  };
  const BADGE_MAP = { antigravity: 'PdM · Antigravity', codex: 'Codex Second Opinion', cli: 'Crucible CLI', panel: '3-Model Panel' };
  const SLASH_CMDS = [
    { cmd: '/web', hasArgs: true, desc: 'Search the web (Antigravity) or get a public GitHub README' },
    { cmd: '/github', hasArgs: true, desc: 'Search public repositories or fetch a README (no key needed)' },
    { cmd: '/overview', hasArgs: false, desc: 'Show the current overview.md' },
    { cmd: '/run', hasArgs: true, desc: 'Run an implementation worker in a worktree (<slug> [--complexity ...] [--auto-merge|--no-auto-merge])' },
    { cmd: '/model', hasArgs: true, desc: 'View or change the PdM model for this session (<id>|auto)' },
    { cmd: '/verify', hasArgs: true, desc: 'Verify the workspace or a worktree ([<slug>])' },
    { cmd: '/review', hasArgs: true, desc: 'Run an independent quality review (<slug> [--quick])' },
    { cmd: '/merge', hasArgs: true, desc: 'Merge a verified worktree (<slug>)' },
    { cmd: '/abort', hasArgs: true, desc: 'Safely stop a worker, review or queue job (<slug> [reason])' },
    { cmd: '/cancel', hasArgs: true, desc: 'Discard the task and record a retrospective (<slug> <reason>)' },
    { cmd: '/revert', hasArgs: true, desc: 'Revert a merged task and retract its lessons (<slug> <reason>)' },
    { cmd: '/queue', hasArgs: true, desc: 'Manage the shared queue (status|submit|approve|retry|cancel|run|reconcile)' },
    { cmd: '/cost', hasArgs: false, desc: 'Show cost and ROI (also supports /cost sync)' },
    { cmd: '/knowledge', hasArgs: true, desc: 'Manage knowledge cards (list|search|check|refresh|add)' },
    { cmd: '/diagnose', hasArgs: false, desc: 'Check CLI, LOC and authentication (Markdown)' },
    { cmd: '/stats', hasArgs: true, desc: 'Show execution flow (Mermaid), time and tokens per task ([slug])' },
    { cmd: '/help', hasArgs: false, desc: 'List slash commands' },
  ];

  const SUPPORTS_DOM_PATCH = (() => {
    try {
      const p = document.createElement('div');
      p.innerHTML = '<p>a</p>';
      return Boolean(
        p.firstElementChild &&
        p.firstElementChild.attributes &&
        p.children &&
        typeof p.firstElementChild.outerHTML === 'string' &&
        typeof p.replaceChild === 'function' &&
        typeof p.removeChild === 'function' &&
        typeof p.insertBefore === 'function'
      );
    } catch { return false; }
  })();

  const SIDEBAR_WIDE_BP = 540;
  const SIDEBAR_DEFAULT_WIDTH = 236;
  const SIDEBAR_MIN_WIDTH = 180;
  const SIDEBAR_MIN_MAIN_WIDTH = 260;
  const SIDEBAR_MAX_RATIO = 0.55;
  const SIDEBAR_WIDTH_STORAGE_KEY = 'crucible.chat.sidebarWidth';
  function getViewportWidth(){
    if (typeof window !== 'undefined' && typeof window.innerWidth === 'number' && window.innerWidth > 0) return window.innerWidth;
    return 640;
  }
  function isWideViewport(){ return getViewportWidth() >= SIDEBAR_WIDE_BP; }
  function getSidebarWidthBounds(){
    const vw = getViewportWidth();
    const maxByRatio = Math.floor(vw * SIDEBAR_MAX_RATIO);
    const maxByMain = Math.max(SIDEBAR_MIN_WIDTH, vw - SIDEBAR_MIN_MAIN_WIDTH);
    const max = Math.max(SIDEBAR_MIN_WIDTH, Math.min(maxByRatio, maxByMain));
    return { min: SIDEBAR_MIN_WIDTH, max };
  }
  function clampSidebarWidth(w, bounds){
    const b = bounds || getSidebarWidthBounds();
    const n = Number(w);
    if (!isFinite(n) || n <= 0) return Math.min(b.max, Math.max(b.min, SIDEBAR_DEFAULT_WIDTH));
    return Math.max(b.min, Math.min(b.max, Math.round(n)));
  }
  function readPersistedSidebarWidth(){
    try {
      if (vscode && typeof vscode.getState === 'function') {
        const st = vscode.getState();
        if (st && typeof st.sidebarWidth === 'number' && isFinite(st.sidebarWidth) && st.sidebarWidth > 0) {
          return Math.round(st.sidebarWidth);
        }
      }
    } catch {}
    try {
      if (typeof window !== 'undefined' && window.localStorage && typeof window.localStorage.getItem === 'function') {
        const raw = Number(window.localStorage.getItem(SIDEBAR_WIDTH_STORAGE_KEY));
        if (isFinite(raw) && raw > 0) return Math.round(raw);
      }
    } catch {}
    return SIDEBAR_DEFAULT_WIDTH;
  }
  function persistSidebarWidth(width){
    const w = Math.round(Number(width));
    if (!isFinite(w) || w <= 0) return;
    try {
      if (vscode && typeof vscode.setState === 'function') {
        const prev = typeof vscode.getState === 'function' ? vscode.getState() : null;
        vscode.setState({ ...(prev && typeof prev === 'object' ? prev : {}), sidebarWidth: w });
      }
    } catch {}
    try {
      if (typeof window !== 'undefined' && window.localStorage && typeof window.localStorage.setItem === 'function') {
        window.localStorage.setItem(SIDEBAR_WIDTH_STORAGE_KEY, String(w));
      }
    } catch {}
  }

  let state = { sessions: [], activeId: null, messages: [], contextTokens: 0, autoRotateTokens: ${DEFAULT_CHAT_AUTO_ROTATE_TOKENS}, running: false, runningBadge: 'antigravity', sessionModel: 'auto', resolvedModel: '', resolvedModelLabel: '', autoDefaultModelLabel: '', modelPresets: [], draft: { text: '', attachments: [] }, orchestratorQueue: null };
  let modelPopoverOpen = false;
  let streamEl = null, streamBodyEl = null, streamStatusEl = null, streamBadgeEl = null;
  let pendingStreamBlocks = [], pendingStreamHtml = '', pendingStreamSessionId = null;
  let renderedStreamBlocks = [], renderedMessageNodes = [], renderedMessageSigs = [], renderedEntries = [];
  let streamGeneration = 0, rafPending = false, rafId = 0, postLayoutPinRafId = 0;
  let armedDeleteSessionId = null, armedDeleteTimer = 0, sessionSearchQuery = '';
  let wideMode = isWideViewport(), wideSidebarOpen = true, narrowDrawerOpen = false;
  let swarmSubStageExpanded = false;
  let primarySwarmTargetMsgId = null;
  let lastInlineThreadStateSig = '';
  let activeInlineThreadStreamTarget = null;
  let sidebarOpen = wideMode ? wideSidebarOpen : narrowDrawerOpen, lastToggleLabelParts = [], swarmBodyExpanded = true, swarmTableGroupMode = 'task', swarmLogExpanded = false, swarmLogFilter = 'decision';
  let lastFlowBoardHtml = '', lastSessionListHtml = '';
  function syncSpinnerPhase(rootEl){
    if (!rootEl) return;
    try {
      if (typeof rootEl.getAnimations === 'function') {
        const anims = rootEl.getAnimations({ subtree: true });
        for (let i = 0; i < anims.length; i += 1) {
          const a = anims[i];
          if (a && a.animationName === 'crucibleSpin') a.startTime = 0;
        }
      }
    } catch {}
  }
  let preferredSidebarWidth = readPersistedSidebarWidth(), appliedSidebarWidth = SIDEBAR_DEFAULT_WIDTH, sidebarResizeState = null;
  let sidebarWinResizeBound = false, sidebarDocResizeBound = false;
  const QUIET_SILENCE_THRESHOLD_SEC = 300;
  let runStart = 0, lastEventAt = 0, monTimer = 0, monLabel = 'Waiting to start...', monActivities = [], monHeartbeat = null, monHeartbeatLink = null, monLogLinks = {}, monQuiet = false;
  let monExpanded = false, lastActsSig = '', forceFollowBottom = false, prevRenderedActiveId = null;
  let timelinePinned = true, lastKnownScrollTop = 0, postLayoutPinPending = false, lastAnnounced = '';
  let pendingAttachments = [], slashMatches = [], slashSel = 0, dragDepth = 0;
  const DRAFT_SAVE_DEBOUNCE_MS = 350;
  const sessionDrafts = new Map(), hydratedDraftSessions = new Set(), dirtyDraftSessions = new Set(), draftSaveTimers = new Map();
  const pendingCommentsBySession = new Map();
  let inlineCommentSeq = 0, inlineCommentTarget = null, hoveredBlockEl = null, hoveredBlockMsgId = '', selectionCommentState = null;
  let lightboxOpen = false, lightboxFileTarget = '', lightboxTriggerEl = null;
  const SAFE_MEDIA_SRC_RE = /^(?:https:\\/\\/|vscode-webview:\\/\\/|vscode-resource:|vscode-webview-resource:)/i;
  const VIDEO_EXT_RE = /\\.(?:mp4|webm|mov|m4v|mkv|avi|wmv|ogv|flv)$/i;
  function isSafeMediaSrc(src){
    return typeof src === 'string' && src.length > 0 && !/[\\x00-\\x1f\\x7f]/.test(src) && SAFE_MEDIA_SRC_RE.test(src);
  }
  function isVideoAtt(a){
    return Boolean(a && (a.isVideo || (!a.isImage && typeof a.path === 'string' && VIDEO_EXT_RE.test(a.path.split(/[?#]/, 1)[0] || ''))));
  }
  function fallbackExecCopy(text){
    if (!document.body || !document.createElement) return false;
    const tmp = document.createElement('textarea');
    tmp.value = text;
    if (tmp.style) { tmp.style.position = 'fixed'; tmp.style.opacity = '0'; }
    document.body.appendChild(tmp);
    if (typeof tmp.select === 'function') tmp.select();
    let ok = false;
    try { ok = typeof document.execCommand === 'function' ? Boolean(document.execCommand('copy')) : false; } catch {}
    if (tmp.parentNode) tmp.parentNode.removeChild(tmp);
    return ok;
  }
  function copyTextWithFeedback(text, btn){
    const val = String(text === undefined || text === null ? '' : text);
    const flashCopied = () => {
      if (!btn) return;
      btn.textContent = 'Copied';
      if (btn._copyTimer) clearTimeout(btn._copyTimer);
      btn._copyTimer = setTimeout(() => { btn.textContent = 'Copy'; btn._copyTimer = 0; }, 1500);
    };
    if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      Promise.resolve(navigator.clipboard.writeText(val)).then(flashCopied).catch(() => {
        if (fallbackExecCopy(val)) flashCopied();
      });
      return;
    }
    if (fallbackExecCopy(val)) flashCopied();
  }
  function stopLightboxVideo(){
    const vidEl = $('lightboxVideo');
    if (!vidEl) return;
    if (typeof vidEl.pause === 'function') try { vidEl.pause(); } catch {}
    if (vidEl.removeAttribute) vidEl.removeAttribute('src');
    vidEl.src = '';
    vidEl.hidden = true;
    if (typeof vidEl.load === 'function') try { vidEl.load(); } catch {}
  }
  function openLightbox(opts){
    const box = $('mediaLightbox');
    if (!box || !opts || !isSafeMediaSrc(opts.src)) {
      if (opts && opts.fileTarget) vscode.postMessage({ type: 'openFile', target: opts.fileTarget });
      return;
    }
    lightboxTriggerEl = opts.triggerEl || (typeof document !== 'undefined' ? document.activeElement : null);
    lightboxFileTarget = opts.fileTarget || '';
    const titleEl = $('lightboxTitle');
    if (titleEl) titleEl.textContent = opts.label || lightboxFileTarget || (opts.kind === 'video' ? 'Video preview' : 'Image preview');
    const openBtn = $('lightboxOpenBtn');
    if (openBtn) openBtn.hidden = !lightboxFileTarget;
    const errEl = $('lightboxError');
    if (errEl) errEl.hidden = true;
    const imgEl = $('lightboxImg');
    const vidEl = $('lightboxVideo');
    if (opts.kind === 'video') {
      if (imgEl) {
        imgEl.hidden = true;
        if (imgEl.removeAttribute) imgEl.removeAttribute('src');
        imgEl.src = '';
      }
      if (vidEl) {
        vidEl.hidden = false;
        if (vidEl.setAttribute) vidEl.setAttribute('src', opts.src);
        vidEl.src = opts.src;
        if (typeof vidEl.load === 'function') try { vidEl.load(); } catch {}
      }
    } else {
      stopLightboxVideo();
      if (imgEl) {
        imgEl.hidden = false;
        if (imgEl.setAttribute) imgEl.setAttribute('src', opts.src);
        imgEl.src = opts.src;
        imgEl.alt = opts.label || '';
      }
    }
    box.hidden = false;
    lightboxOpen = true;
    focusNoScroll($('lightboxCloseBtn'));
  }
  function closeLightbox(restoreFocus){
    const box = $('mediaLightbox');
    if (!lightboxOpen && (!box || box.hidden)) return;
    lightboxOpen = false;
    lightboxFileTarget = '';
    if (box) box.hidden = true;
    const imgEl = $('lightboxImg');
    if (imgEl) {
      if (imgEl.removeAttribute) imgEl.removeAttribute('src');
      imgEl.src = '';
      imgEl.hidden = true;
    }
    stopLightboxVideo();
    const errEl = $('lightboxError');
    if (errEl) errEl.hidden = true;
    const opener = lightboxTriggerEl;
    lightboxTriggerEl = null;
    if (restoreFocus && opener && typeof opener.focus === 'function') focusNoScroll(opener);
  }
  function openPreviewFromEl(trigger){
    if (!trigger || !trigger.getAttribute) return false;
    const kind = trigger.getAttribute('data-preview-kind');
    const src = trigger.getAttribute('data-preview-src') || '';
    const fileTarget = trigger.getAttribute('data-file') || '';
    const label = trigger.getAttribute('data-preview-label') || '';
    if (kind !== 'image' && kind !== 'video') return false;
    openLightbox({ kind, src, fileTarget, label, triggerEl: trigger });
    return true;
  }
  function handleMediaError(e){
    const el = e && e.target;
    if (!el || !el.tagName) return;
    const tag = String(el.tagName).toUpperCase();
    if (tag !== 'IMG' && tag !== 'VIDEO') return;
    const srcAttr = el.getAttribute ? el.getAttribute('src') : el.src;
    if (!srcAttr) return;
    if (el.id === 'lightboxImg' || el.id === 'lightboxVideo') {
      el.hidden = true;
      const errEl = $('lightboxError');
      if (errEl) errEl.hidden = false;
      return;
    }
    const card = el.closest ? (el.closest('.msg-att-card') || el.closest('.md-img-card') || el.closest('.att-preview-card')) : null;
    if (!card) return;
    el.hidden = true;
    if (card.classList && card.classList.add) card.classList.add('is-media-error');
    if (card.classList && card.classList.contains && card.classList.contains('is-image')) {
      const imgBtn = card.querySelector ? card.querySelector('.msg-img-btn') : null;
      if (imgBtn) imgBtn.hidden = true;
    }
    const fb = card.querySelector ? card.querySelector('.media-error-fallback') : null;
    if (fb) fb.hidden = false;
  }
  if (document.addEventListener) document.addEventListener('error', handleMediaError, true);
${ACTIVITY_TREE_SCRIPT}

  function cancelPendingStreamRaf(){
    if (rafId && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId);
    rafId = 0;
    rafPending = false;
  }

  function cancelPendingPinRaf(){
    if (postLayoutPinRafId && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(postLayoutPinRafId);
    postLayoutPinRafId = 0;
    postLayoutPinPending = false;
  }

  function isNearBottom(el, threshold){
    if (!el) return true;
    return el.scrollHeight - el.scrollTop - el.clientHeight <= (threshold === undefined ? 48 : threshold);
  }
  function nearBottom(){ return isNearBottom($('timeline'), 48); }

  function syncTimelinePinBeforeMutation(){
    const tl = $('timeline');
    if (!tl) return true;
    if (tl.scrollTop !== lastKnownScrollTop) {
      timelinePinned = nearBottom();
      lastKnownScrollTop = tl.scrollTop;
    }
    return timelinePinned;
  }

  function pinTimelineToBottom(){
    const tl = $('timeline');
    if (!tl) return;
    if (!Array.isArray(state.messages) || state.messages.length === 0) {
      tl.scrollTop = 0;
      lastKnownScrollTop = 0;
      timelinePinned = true;
      return;
    }
    tl.scrollTop = tl.scrollHeight;
    lastKnownScrollTop = tl.scrollTop;
    timelinePinned = true;
  }

  function schedulePostLayoutPin(){
    if (postLayoutPinPending || !timelinePinned) return;
    postLayoutPinPending = true;
    const scheduledGen = streamGeneration;
    const scheduledSessionId = state.activeId || null;
    const id = requestAnimationFrame(() => {
      if (scheduledGen !== streamGeneration || scheduledSessionId !== (state.activeId || null)) return;
      postLayoutPinPending = false;
      postLayoutPinRafId = 0;
      const tl = $('timeline');
      if (!tl || !timelinePinned) return;
      if (tl.scrollTop !== lastKnownScrollTop) {
        timelinePinned = nearBottom();
        lastKnownScrollTop = tl.scrollTop;
        if (!timelinePinned) return;
      }
      pinTimelineToBottom();
    });
    if (postLayoutPinPending) postLayoutPinRafId = id;
  }

  function announceMonitorState(text){
    const next = text || '';
    if (next === lastAnnounced) return;
    lastAnnounced = next;
    const liveEl = $('monLive');
    if (liveEl) liveEl.textContent = next;
  }

  function autoResizeInput(){
    const el = $('promptInput');
    const cs = getComputedStyle(el);
    const lh = parseFloat(cs.lineHeight) || 19;
    const padY = (parseFloat(cs.paddingTop) || 0) + (parseFloat(cs.paddingBottom) || 0);
    const borderY = (parseFloat(cs.borderTopWidth) || 0) + (parseFloat(cs.borderBottomWidth) || 0);
    const maxH = Math.round(lh * 10 + padY + borderY);
    el.style.height = 'auto';
    const nextH = Math.min(el.scrollHeight, maxH);
    el.style.height = nextH + 'px';
    el.style.overflowY = el.scrollHeight > maxH ? 'auto' : 'hidden';
  }

  function renderAttachments(){
    const bar = $('attachBar');
    if (!pendingAttachments.length) { bar.classList.remove('has-items'); bar.innerHTML = ''; return; }
    bar.classList.add('has-items');
    bar.innerHTML = pendingAttachments.map((a, idx) => {
      const safePath = esc(a.path || '');
      const safeLabel = esc(a.label || '');
      const isVid = isVideoAtt(a);
      const hasSafeSrc = isSafeMediaSrc(a.previewUri);
      if (a.isImage && hasSafeSrc) {
        const safeSrc = esc(a.previewUri);
        return '<span class="att-preview-card is-image" title="'+safePath+'">' +
          '<button type="button" class="att-thumb-btn" data-preview-kind="image" data-preview-src="'+safeSrc+'" data-file="'+safePath+'" data-preview-label="'+safeLabel+'" aria-label="Enlarge image: '+safeLabel+'">' +
            '<img class="att-thumb-img" src="'+safeSrc+'" alt="'+safeLabel+'" loading="lazy" decoding="async" />' +
          '</button>' +
          '<span class="att-preview-footer"><span class="att-preview-name">'+safeLabel+'</span><button type="button" class="chip-rm" data-idx="'+idx+'" aria-label="Remove attachment">×</button></span>' +
        '</span>';
      }
      if (isVid && hasSafeSrc) {
        const safeSrc = esc(a.previewUri);
        return '<span class="att-preview-card is-video" title="'+safePath+'">' +
          '<button type="button" class="att-thumb-btn" data-preview-kind="video" data-preview-src="'+safeSrc+'" data-file="'+safePath+'" data-preview-label="'+safeLabel+'" aria-label="Enlarge video: '+safeLabel+'">' +
            '<video class="att-video-thumb" src="'+safeSrc+'" muted playsinline preload="metadata"></video>' +
            '<span class="media-error-fallback" hidden>🎬</span>' +
            '<span class="att-video-badge" aria-hidden="true">▶</span>' +
          '</button>' +
          '<span class="att-preview-footer"><span class="att-preview-name">'+safeLabel+'</span><button type="button" class="chip-rm" data-idx="'+idx+'" aria-label="Remove attachment">×</button></span>' +
        '</span>';
      }
      return '<span class="chip" title="'+safePath+'">'+(a.isImage?'🖼 ':isVid?'🎬 ':'📄 ')+'<span>'+safeLabel+'</span><button type="button" class="chip-rm" data-idx="'+idx+'" aria-label="Remove attachment">×</button></span>';
    }).join('');
  }

  function cloneDraftAttachment(a){
    if (!a || typeof a.path !== 'string' || !a.path) return null;
    const out = { path: a.path, label: typeof a.label === 'string' && a.label ? a.label : a.path, isImage: Boolean(a.isImage) };
    if (isVideoAtt(a)) out.isVideo = true;
    if (typeof a.previewUri === 'string' && a.previewUri) out.previewUri = a.previewUri;
    return out;
  }
  function cloneDraftAttachments(list){
    if (!Array.isArray(list)) return [];
    const out = [];
    for (let i = 0; i < list.length; i += 1) {
      const cloned = cloneDraftAttachment(list[i]);
      if (cloned) out.push(cloned);
    }
    return out;
  }
  function serializeDraftAttachments(list){
    if (!Array.isArray(list)) return [];
    const out = [];
    for (let i = 0; i < list.length; i += 1) {
      const a = list[i];
      if (!a || typeof a.path !== 'string' || !a.path) continue;
      const item = { path: a.path, label: typeof a.label === 'string' && a.label ? a.label : a.path, isImage: Boolean(a.isImage) };
      if (isVideoAtt(a)) item.isVideo = true;
      out.push(item);
    }
    return out;
  }
  function normalizeLocalDraft(raw){
    const text = raw && typeof raw.text === 'string' ? raw.text : '';
    return { text, attachments: cloneDraftAttachments(raw && raw.attachments) };
  }
  function draftsMatch(a, b){
    const da = normalizeLocalDraft(a), db = normalizeLocalDraft(b);
    if (da.text !== db.text || da.attachments.length !== db.attachments.length) return false;
    for (let i = 0; i < da.attachments.length; i += 1) {
      const x = da.attachments[i], y = db.attachments[i];
      if (x.path !== y.path || x.label !== y.label || Boolean(x.isImage) !== Boolean(y.isImage) || Boolean(x.isVideo) !== Boolean(y.isVideo)) return false;
    }
    return true;
  }
  function storeDraftForSession(sid, draft){
    if (!sid) return;
    const norm = normalizeLocalDraft(draft);
    if (!norm.text && !norm.attachments.length) sessionDrafts.delete(sid);
    else sessionDrafts.set(sid, norm);
  }
  function snapshotComposerDraft(){
    const inp = $('promptInput');
    return { text: inp && typeof inp.value === 'string' ? inp.value : '', attachments: cloneDraftAttachments(pendingAttachments) };
  }
  function applyComposerDraft(draft){
    const norm = normalizeLocalDraft(draft);
    const inp = $('promptInput');
    if (inp) inp.value = norm.text;
    pendingAttachments = cloneDraftAttachments(norm.attachments);
    closeSlashMenu();
    renderAttachments();
    autoResizeInput();
  }
  function cancelDraftSaveTimer(sid){
    if (!sid) return;
    const timer = draftSaveTimers.get(sid);
    if (timer) { clearTimeout(timer); draftSaveTimers.delete(sid); }
  }
  function clearSessionDraftState(sid){
    if (!sid) return;
    cancelDraftSaveTimer(sid);
    sessionDrafts.delete(sid);
    hydratedDraftSessions.delete(sid);
    dirtyDraftSessions.delete(sid);
  }
  function flushDraftSave(sid){
    if (!sid) return;
    cancelDraftSaveTimer(sid);
    if (!dirtyDraftSessions.has(sid)) return;
    dirtyDraftSessions.delete(sid);
    const stored = sessionDrafts.get(sid);
    const text = stored && typeof stored.text === 'string' ? stored.text : '';
    const attachments = serializeDraftAttachments(stored && stored.attachments);
    vscode.postMessage({ type: 'saveDraft', sessionId: sid, text, attachments });
  }
  function scheduleDraftSave(sid){
    if (!sid) return;
    cancelDraftSaveTimer(sid);
    const timer = setTimeout(() => {
      draftSaveTimers.delete(sid);
      flushDraftSave(sid);
    }, DRAFT_SAVE_DEBOUNCE_MS);
    draftSaveTimers.set(sid, timer);
  }
  function snapshotSessionDraft(sid){
    if (!sid) return;
    const snap = snapshotComposerDraft();
    const prev = sessionDrafts.get(sid);
    storeDraftForSession(sid, snap);
    hydratedDraftSessions.add(sid);
    if (!draftsMatch(prev, snap)) dirtyDraftSessions.add(sid);
  }
  function syncActiveDraft(schedulePersist){
    const sid = state.activeId;
    if (!sid) return;
    const snap = snapshotComposerDraft();
    const prev = sessionDrafts.get(sid);
    const changed = !draftsMatch(prev, snap);
    storeDraftForSession(sid, snap);
    hydratedDraftSessions.add(sid);
    if (changed) {
      dirtyDraftSessions.add(sid);
      if (schedulePersist) scheduleDraftSave(sid);
    }
  }
  function pruneSessionDrafts(sessions, activeId, runningIds){
    if (!Array.isArray(sessions) || sessions.length === 0) return;
    const valid = new Set(sessions.map((s) => s && s.id).filter(Boolean));
    if (activeId) valid.add(activeId);
    if (Array.isArray(runningIds)) {
      for (let i = 0; i < runningIds.length; i += 1) if (runningIds[i]) valid.add(runningIds[i]);
    }
    for (const sid of Array.from(draftSaveTimers.keys())) if (!valid.has(sid)) cancelDraftSaveTimer(sid);
    for (const sid of Array.from(sessionDrafts.keys())) if (!valid.has(sid)) sessionDrafts.delete(sid);
    for (const sid of Array.from(hydratedDraftSessions.values())) if (!valid.has(sid)) hydratedDraftSessions.delete(sid);
    for (const sid of Array.from(dirtyDraftSessions.values())) if (!valid.has(sid)) dirtyDraftSessions.delete(sid);
  }
  function mergeAttachmentsInto(targetList, incomingList){
    if (!Array.isArray(incomingList) || !Array.isArray(targetList)) return false;
    let changed = false;
    for (let i = 0; i < incomingList.length; i += 1) {
      const cloned = cloneDraftAttachment(incomingList[i]);
      if (!cloned) continue;
      const existing = targetList.find((x) => x.path === cloned.path);
      if (!existing) {
        targetList.push(cloned);
        changed = true;
      } else {
        if (!existing.previewUri && cloned.previewUri) existing.previewUri = cloned.previewUri;
        if (!existing.isVideo && cloned.isVideo) { existing.isVideo = true; changed = true; }
      }
    }
    return changed;
  }
  function addAttachments(list){
    if (!Array.isArray(list)) return;
    mergeAttachmentsInto(pendingAttachments, list);
    renderAttachments();
    syncActiveDraft(true);
  }

  function closeSlashMenu(){ slashMatches = []; slashSel = 0; $('slashMenu').classList.remove('open'); $('slashMenu').innerHTML = ''; }

  function renderSlashMenu(){
    const menu = $('slashMenu');
    if (!slashMatches.length) { menu.classList.remove('open'); menu.innerHTML = ''; return; }
    menu.innerHTML = slashMatches.map((item, idx) =>
      '<div class="slash-item'+(idx===slashSel?' sel':'')+'" data-idx="'+idx+'"><span class="slash-cmd">'+esc(item.cmd)+'</span><span class="slash-desc">'+esc(item.desc)+'</span></div>'
    ).join('');
    menu.classList.add('open');
  }

  function updateSlashMenu(){
    const val = $('promptInput').value;
    if (!/^\\/[a-z0-9-]*$/i.test(val)) { closeSlashMenu(); return; }
    const q = val.toLowerCase();
    slashMatches = SLASH_CMDS.filter((c) => c.cmd.startsWith(q));
    if (!slashMatches.length) { closeSlashMenu(); return; }
    if (slashSel >= slashMatches.length) slashSel = 0;
    renderSlashMenu();
  }

  function applySlashSelection(idx){
    const item = slashMatches[idx];
    if (!item) return;
    const inp = $('promptInput');
    inp.value = item.cmd + (item.hasArgs ? ' ' : '');
    closeSlashMenu();
    inp.focus();
    autoResizeInput();
    syncActiveDraft(true);
  }

  function renderStepsHtml(msgId, acts, dur){
    if (!acts || !acts.length) return '';
    const ui = getSessionTreeUi(state.activeId);
    const treeHtml = renderActivityTreeHtml(acts, null, 'msg:' + msgId, state.activeId);
    const isOpen = msgId && ui.expandedDetails.has(msgId) ? ' open' : '';
    const idAttr = msgId ? ' data-msg-id="'+esc(msgId)+'"' : '';
    return '<details class="steps"'+idAttr+isOpen+'><summary>Run history '+acts.length+(dur!==undefined?' · '+dur.toFixed(1)+'s':'')+'</summary><ul class="step-list act-tree-root">'+treeHtml+'</ul></details>';
  }

  function renderCopyMsgBtnHtml(msgId, idx){
    return '<button type="button" class="copy-msg-btn" data-msg-id="'+esc(msgId || '')+'" data-msg-idx="'+esc(String(idx))+'" aria-label="Copy message" title="Copy source">Copy</button>';
  }

  function renderCommentMsgBtnHtml(kind, msgId, idx, label){
    const safeLabel = esc(label || 'Comment on this response');
    return '<button type="button" class="comment-msg-btn" data-comment-kind="'+esc(kind || 'message')+'" data-msg-id="'+esc(msgId || '')+'" data-msg-idx="'+esc(String(idx))+'" aria-label="'+safeLabel+'" title="'+safeLabel+'">💬 Comment</button>';
  }

  function truncateCommentQuote(raw, maxLen){
    const clean = String(raw || '').replace(/\\r\\n/g, '\\n').replace(/[ \\t]+/g, ' ').trim();
    const limit = maxLen || 240;
    if (clean.length <= limit) return clean;
    return clean.slice(0, Math.max(1, limit - 1)).trimEnd() + '…';
  }

  function getSessionComments(sid){
    const key = sid || '__default__';
    let list = pendingCommentsBySession.get(key);
    if (!list) { list = []; pendingCommentsBySession.set(key, list); }
    return list;
  }

  function pruneSessionComments(sessions, activeId, runningIds){
    if (!Array.isArray(sessions) || sessions.length === 0) return;
    const valid = new Set(sessions.map((s) => s && s.id).filter(Boolean));
    if (activeId) valid.add(activeId);
    if (Array.isArray(runningIds)) {
      for (let i = 0; i < runningIds.length; i += 1) if (runningIds[i]) valid.add(runningIds[i]);
    }
    for (const k of Array.from(pendingCommentsBySession.keys())) {
      if (k !== '__default__' && !valid.has(k)) pendingCommentsBySession.delete(k);
    }
  }

  function inferTaskSlug(explicitSlug, label, quote){
    const re = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
    const clean = (v) => {
      const s = String(v || '').trim().toLowerCase();
      return re.test(s) ? s : '';
    };
    const direct = clean(explicitSlug);
    if (direct) return direct;
    const text = String(label || '') + '\\n' + String(quote || '');
    const m1 = /(?:Execution flow:|Completion report\\s*·|Flow:|Log:|実行フロー:|STATSPACK:|完了報告\\s*·|フロー:|ログ:)\\s*([a-z0-9]+(?:-[a-z0-9]+)*)/i.exec(text);
    if (m1 && clean(m1[1])) return clean(m1[1]);
    const m2 = /\\(([a-z0-9]+(?:-[a-z0-9]+)*)\\)/.exec(text);
    if (m2 && clean(m2[1])) return clean(m2[1]);
    return '';
  }

  function formatShortCommentLabel(label, taskSlug){
    let lbl = String(label || '').replace(/^(?:Execution flow|Flow|Log|実行フロー|STATSPACK|フロー|ログ):\\s*/i, '').trim();
    if (taskSlug) {
      const escSlug = taskSlug.replace(/[.*+?^$\{}()|[\\]\\\\]/g, '\\\\$&');
      lbl = lbl
        .replace(new RegExp('\\\\s*·\\\\s*' + escSlug + '$', 'i'), '')
        .replace(new RegExp('^' + escSlug + '\\\\s*', 'i'), '')
        .replace(/^\\(([^)]+)\\)$/, '$1')
        .trim();
    }
    return lbl === taskSlug ? '' : lbl;
  }

  function formatPendingCommentsMarkdown(comments, trailingText){
    const parts = [];
    for (let i = 0; i < comments.length; i += 1) {
      const c = comments[i];
      if (!c || !c.comment) continue;
      const prefixBits = [];
      if (c.taskSlug) prefixBits.push(c.taskSlug);
      const shortLbl = formatShortCommentLabel(c.label, c.taskSlug);
      if (shortLbl) prefixBits.push(shortLbl);
      const prefix = prefixBits.length > 0 ? ('[' + Array.from(new Set(prefixBits)).join(' · ') + '] ') : '';
      const quote = truncateCommentQuote(c.quote || '', 240);
      if (quote) {
        const quotedLines = quote.split('\\n').map((line, idx) => '> ' + (idx === 0 ? prefix : '') + line).join('\\n');
        parts.push(quotedLines + '\\n\\n' + c.comment);
      } else if (prefix) {
        parts.push('> ' + prefix.trim() + '\\n\\n' + c.comment);
      } else {
        parts.push(c.comment);
      }
    }
    const extra = String(trailingText || '').trim();
    if (extra) parts.push(extra);
    return parts.join('\\n\\n---\\n\\n');
  }

  function hideFloatingCommentTriggers(){
    const blockBtn = $('blockCommentTrigger');
    if (blockBtn) blockBtn.hidden = true;
    const selBtn = $('selectionCommentBtn');
    if (selBtn) selBtn.hidden = true;
    hoveredBlockEl = null;
    hoveredBlockMsgId = '';
    selectionCommentState = null;
  }

  function parkInlineCommentEditor(){
    const ed = $('inlineCommentEditor');
    const host = $('inlineCommentHost');
    if (!ed || !host) return;
    if (ed.parentNode === host) return;
    if (ed.parentNode && typeof ed.parentNode.removeChild === 'function') {
      ed.parentNode.removeChild(ed);
    }
    if (typeof host.appendChild === 'function') {
      const already = Array.isArray(host.children) && host.children.indexOf(ed) !== -1;
      if (!already) host.appendChild(ed);
    }
  }

  function closeInlineCommentEditor(){
    inlineCommentTarget = null;
    const inp = $('inlineCommentInput');
    if (inp) inp.value = '';
    parkInlineCommentEditor();
  }

  function syncInlineCommentButtonsDisabled(){
    const isBusy = Boolean(state.running || (state.worktree && state.worktree.busy));
    const sendBtn = $('inlineCommentSendBtn');
    if (sendBtn) sendBtn.disabled = isBusy;
    const tl = $('timeline');
    if (tl && typeof tl.querySelectorAll === 'function') {
      const rBtns = tl.querySelectorAll('button.inline-thread-reply-btn');
      for (let i = 0; i < rBtns.length; i += 1) {
        rBtns[i].disabled = isBusy;
      }
    }
  }

  function mountEditorForTarget(target, anchorEl, mode){
    const ed = $('inlineCommentEditor');
    if (!ed) return;
    const host = $('inlineCommentHost');
    if (mode === 'after' && anchorEl && anchorEl.parentNode && typeof anchorEl.parentNode.insertBefore === 'function') {
      if (ed.parentNode && typeof ed.parentNode.removeChild === 'function') ed.parentNode.removeChild(ed);
      anchorEl.parentNode.insertBefore(ed, anchorEl.nextSibling || null);
      return;
    }
    if (anchorEl && typeof anchorEl.appendChild === 'function') {
      if (ed.parentNode && typeof ed.parentNode.removeChild === 'function') ed.parentNode.removeChild(ed);
      anchorEl.appendChild(ed);
      return;
    }
    if (host && typeof host.appendChild === 'function') {
      if (ed.parentNode && typeof ed.parentNode.removeChild === 'function') ed.parentNode.removeChild(ed);
      host.appendChild(ed);
    }
  }

  function listCommentableBlocks(msgEl){
    if (!msgEl || typeof msgEl.querySelectorAll !== 'function') return [];
    const bodyEl = findMsgBodyChild(msgEl);
    if (!bodyEl || typeof bodyEl.querySelectorAll !== 'function') return [];
    const raw = Array.from(bodyEl.querySelectorAll('tr, pre, .code-wrap, .mermaid-wrap, blockquote, li, p, h1, h2, h3, h4'));
    return raw.filter((el) => {
      if (!el || typeof el.closest !== 'function') return false;
      if (el.closest('.inline-thread') || el.closest('#inlineCommentEditor') || el.closest('.swarm-panel')) return false;
      if (el.tagName === 'TR' && el.closest('thead')) return false;
      return true;
    });
  }

  function findContinuationItemById(targetMsgEl, msgId){
    if (!targetMsgEl || !msgId || typeof targetMsgEl.querySelectorAll !== 'function') return null;
    const items = targetMsgEl.querySelectorAll('.msg-continuation-item');
    for (let i = 0; i < items.length; i += 1) {
      const it = items[i];
      if (it && it.getAttribute && it.getAttribute('data-msg-id') === msgId) return it;
    }
    return null;
  }

  function resolveBlockAnchorEl(targetMsgEl, anchor){
    if (!targetMsgEl || !anchor || anchor.targetKind !== 'block') return null;
    const blockRoot = (anchor.msgId && findContinuationItemById(targetMsgEl, anchor.msgId)) || targetMsgEl;
    const blocks = listCommentableBlocks(blockRoot);
    if (blocks.length === 0) return null;
    if (typeof anchor.blockIndex === 'number' && Number.isInteger(anchor.blockIndex) && anchor.blockIndex >= 0 && anchor.blockIndex < blocks.length) {
      return blocks[anchor.blockIndex];
    }
    const qNorm = formatCommentQuotePreview(anchor.quote || '').toLowerCase();
    if (qNorm) {
      const needle = qNorm.slice(0, 60);
      for (let i = 0; i < blocks.length; i += 1) {
        const txt = formatCommentQuotePreview(blocks[i].textContent || '').toLowerCase();
        if (txt && (txt.indexOf(needle) !== -1 || needle.indexOf(txt.slice(0, 40)) !== -1)) return blocks[i];
      }
    }
    return null;
  }

  function mountNodeAtBlockAnchor(node, targetMsgEl, anchor){
    if (!node) return false;
    if (node.classList && typeof node.classList.remove === 'function') {
      node.classList.remove('is-after-swarm-card');
    }
    const removeCurrent = () => {
      if (node.parentNode && typeof node.parentNode.removeChild === 'function') {
        node.parentNode.removeChild(node);
      }
    };
    const kind = anchor && anchor.targetKind ? String(anchor.targetKind) : 'message';
    if (kind === 'report' && targetMsgEl && anchor && anchor.msgId) {
      const contItem = findContinuationItemById(targetMsgEl, anchor.msgId);
      if (contItem && typeof contItem.appendChild === 'function') {
        removeCurrent();
        contItem.appendChild(node);
        return true;
      }
    }
    if (kind === 'block' && targetMsgEl) {
      let blk = resolveBlockAnchorEl(targetMsgEl, anchor);
      if (blk) {
        const tag = String(blk.tagName || '').toUpperCase();
        if (tag === 'TR' && typeof blk.closest === 'function') {
          blk = blk.closest('.table-wrap') || blk.closest('table') || blk;
        }
        const bTag = String(blk.tagName || '').toUpperCase();
        removeCurrent();
        if (bTag === 'LI' && typeof blk.appendChild === 'function') {
          blk.appendChild(node);
          return true;
        }
        if (blk.parentNode && typeof blk.parentNode.insertBefore === 'function') {
          blk.parentNode.insertBefore(node, blk.nextSibling || null);
          return true;
        }
      }
    }
    if (kind === 'swarm-row' && targetMsgEl) {
      const card = typeof targetMsgEl.querySelector === 'function' ? targetMsgEl.querySelector('.swarm-summary-card') : null;
      if (card && card.parentNode === targetMsgEl && typeof targetMsgEl.insertBefore === 'function') {
        removeCurrent();
        if (node.classList && typeof node.classList.add === 'function') {
          node.classList.add('is-after-swarm-card');
        }
        targetMsgEl.insertBefore(node, card.nextSibling || null);
        return true;
      }
    }
    if (targetMsgEl && typeof targetMsgEl.appendChild === 'function') {
      removeCurrent();
      targetMsgEl.appendChild(node);
      return true;
    }
    return false;
  }

  function getThreadGroupKey(anchor){
    const kind = anchor && anchor.targetKind ? String(anchor.targetKind) : 'message';
    const mid = anchor && anchor.msgId ? String(anchor.msgId) : '';
    const slug = anchor && anchor.taskSlug ? String(anchor.taskSlug) : '';
    const bi = anchor && typeof anchor.blockIndex === 'number' && Number.isInteger(anchor.blockIndex) && anchor.blockIndex >= 0
      ? String(anchor.blockIndex)
      : '';
    return [mid, kind, bi, slug].join('|');
  }

  function openInlineCommentEditor(target, anchorEl, mode){
    if (!target) return;
    hideFloatingCommentTriggers();
    const resolvedTaskSlug = inferTaskSlug(target.taskSlug, target.label, target.quote);
    const blockIdx = typeof target.blockIndex === 'number' && Number.isInteger(target.blockIndex) && target.blockIndex >= 0
      ? target.blockIndex
      : undefined;
    inlineCommentTarget = {
      msgId: target.msgId || '',
      targetKind: target.targetKind || 'message',
      taskSlug: resolvedTaskSlug,
      ...(blockIdx !== undefined ? { blockIndex: blockIdx } : {}),
      label: target.label || 'Comment',
      quote: truncateCommentQuote(target.quote || '', 240),
      editingId: '',
    };
    const tagEl = $('inlineCommentTag');
    if (tagEl) {
      const taskHint = resolvedTaskSlug ? (' [' + resolvedTaskSlug + ']') : '';
      tagEl.textContent = '💬 ' + inlineCommentTarget.label + taskHint;
    }
    const quoteEl = $('inlineCommentQuote');
    if (quoteEl) {
      if (inlineCommentTarget.quote) {
        quoteEl.hidden = false;
        quoteEl.textContent = inlineCommentTarget.quote;
      } else {
        quoteEl.hidden = true;
        quoteEl.textContent = '';
      }
    }
    const inp = $('inlineCommentInput');
    if (inp) inp.value = target.initialText || '';
    syncInlineCommentButtonsDisabled();
    mountEditorForTarget(inlineCommentTarget, anchorEl, mode);
    if (typeof edScrollIntoView === 'function') edScrollIntoView($('inlineCommentEditor'));
    if (inp && typeof inp.focus === 'function') inp.focus();
  }

  function edScrollIntoView(el){
    if (el && typeof el.scrollIntoView === 'function') {
      try { el.scrollIntoView({ block: 'nearest' }); } catch {}
    }
  }

  function formatCommentQuotePreview(raw){
    return String(raw || '')
      .replace(/!?\\[([^\\]\\n]*)\\]\\([^)\\n]+\\)/g, '$1')
      .replace(/\`([^\`]*)\`/g, '$1')
      .replace(/\\*\\*((?:(?!\\*\\*).)+)\\*\\*/g, '$1')
      .replace(/~~((?:(?!~~).)+)~~/g, '$1')
      .replace(/^\\s*#{1,6}\\s+/, '')
      .replace(/\\s+/g, ' ')
      .trim();
  }

  function buildInlineCommentCardHtml(c, opts){
    const isSent = Boolean(opts && opts.sent);
    const taskSlug = c.taskSlug || inferTaskSlug('', c.label, c.quote);
    const statePill = isSent
      ? '<span class="cmt-state-pill is-sent">↳ Sent</span>'
      : '<span class="cmt-state-pill is-draft">Draft</span>';
    const taskPill = taskSlug ? '<span class="cmt-task-pill" title="Target task: '+esc(taskSlug)+'">'+esc(taskSlug)+'</span>' : '';
    const shortLabel = formatShortCommentLabel(c.label, taskSlug);
    const labelText = shortLabel || (taskSlug ? '' : 'Comment');
    const labelHtml = labelText ? '<span class="inline-comment-card-label">'+esc(labelText)+'</span>' : '';
    const timeHtml = isSent && opts && opts.createdAt ? renderMsgTimeHtml(opts.createdAt) : '';
    const previewQuote = formatCommentQuotePreview(c.quote);
    const quoteHtml = previewQuote ? '<div class="inline-comment-card-quote">'+esc(previewQuote)+'</div>' : '';
    const actionsHtml = isSent
      ? (opts && opts.jumpMsgId
          ? '<button type="button" class="cmt-jump-btn" data-jump-msg-id="'+esc(opts.jumpMsgId)+'" title="'+(opts.hasReply ? 'Go to the reply to this comment' : 'Go to sent message')+'">'+(opts.hasReply ? '↓ Reply' : '↓ Sent')+'</button>'
          : '')
      : '<button type="button" class="inline-comment-card-btn is-edit" data-comment-edit-id="'+esc(c.id)+'" title="Edit comment" aria-label="Edit comment">✎</button>' +
        '<button type="button" class="inline-comment-card-btn is-remove" data-comment-remove-id="'+esc(c.id)+'" title="Delete comment" aria-label="Delete comment">×</button>';
    return '<div class="inline-comment-card '+(isSent ? 'is-sent' : 'is-draft')+'" data-comment-id="'+esc(c.id)+'">' +
      '<div class="inline-comment-card-head">' +
        '<span class="inline-comment-card-meta">'+statePill+taskPill+labelHtml+timeHtml+'</span>' +
        '<span class="inline-comment-card-actions">'+actionsHtml+'</span>' +
      '</div>' +
      quoteHtml +
      '<div class="inline-comment-card-text">'+esc(c.comment)+'</div>' +
    '</div>';
  }

  function findMessageContainerById(msgId){
    if (!msgId) return null;
    for (let i = 0; i < renderedMessageNodes.length; i += 1) {
      const node = renderedMessageNodes[i];
      if (!node) continue;
      if (node.getAttribute && node.getAttribute('data-msg-id') === msgId) return node;
      const entry = renderedEntries[i];
      if (entry && entry.continuations && entry.continuations.some((c) => c && c.msg && c.msg.id === msgId)) return node;
    }
    const tl = $('timeline');
    if (tl && typeof tl.querySelectorAll === 'function') {
      const msgs = tl.querySelectorAll('.msg.assistant');
      for (let i = 0; i < msgs.length; i += 1) {
        if (msgs[i].getAttribute && msgs[i].getAttribute('data-msg-id') === msgId) return msgs[i];
      }
    }
    return null;
  }

  function buildInlineThreadTurnHtml(turn){
    const anchor = turn.anchor;
    const taskSlug = anchor.taskSlug || inferTaskSlug('', anchor.label, anchor.quote);
    const taskPill = taskSlug ? '<span class="cmt-task-pill" title="Target task: '+esc(taskSlug)+'">'+esc(taskSlug)+'</span>' : '';
    const shortLabel = formatShortCommentLabel(anchor.label, taskSlug);
    const labelHtml = shortLabel ? '<span class="inline-comment-card-label">'+esc(shortLabel)+'</span>' : '';
    const userTime = renderMsgTimeHtml(turn.userMsg.createdAt);
    const repliesHtml = turn.replies.map((rm) => {
      const rTime = renderMsgTimeHtml(rm.createdAt);
      const rBadge = rm.providerBadge ? '<span class="badge badge-'+esc(rm.providerBadge)+'">'+esc(BADGE_MAP[rm.providerBadge] || rm.providerBadge)+'</span>' : '';
      const rDur = typeof rm.durationSec === 'number' && Number.isFinite(rm.durationSec) ? '<span class="msg-dur">'+esc(rm.durationSec.toFixed(1))+'s</span>' : '';
      const bodyHtml = rm.html || ('<p>'+esc(rm.markdown || '')+'</p>');
      const errHtml = rm.error ? '<div class="errbox">'+esc(rm.error)+'</div>' : '';
      return '<div class="inline-thread-reply" data-thread-reply-msg-id="'+esc(rm.id || '')+'">' +
        '<div class="inline-thread-reply-head"><span class="inline-thread-reply-meta">'+rBadge+rTime+rDur+'</span></div>' +
        '<div class="inline-thread-reply-body msg-body">'+bodyHtml+'</div>' +
        errHtml +
      '</div>';
    }).join('');
    return '<div class="inline-thread-turn" data-thread-user-msg-id="'+esc(turn.userMsg.id || '')+'">' +
      '<div class="inline-thread-user">' +
        '<div class="inline-thread-user-head"><span class="cmt-state-pill is-sent">↳ Comment</span>'+taskPill+labelHtml+userTime+'</div>' +
        '<div class="inline-thread-user-text">'+esc(anchor.comment)+'</div>' +
      '</div>' +
      repliesHtml +
    '</div>';
  }

  function mountStreamInThreadHost(host){
    if (!host || !streamEl || typeof host.appendChild !== 'function') return;
    const actionsRow = typeof host.querySelector === 'function'
      ? host.querySelector('.inline-thread-actions')
      : null;
    if (streamEl.parentNode === host && (!actionsRow || streamEl.nextSibling === actionsRow)) return;
    if (streamEl.parentNode && typeof streamEl.parentNode.removeChild === 'function') {
      streamEl.parentNode.removeChild(streamEl);
    }
    if (actionsRow && typeof host.insertBefore === 'function') {
      host.insertBefore(streamEl, actionsRow);
    } else {
      host.appendChild(streamEl);
    }
  }

  function renderInlineCommentCards(){
    const tl = $('timeline');
    const partitioned = partitionTimelineMessages(Array.isArray(state.messages) ? state.messages : []);
    const threads = partitioned.inlineThreads;
    const pendingThreadKey = partitioned.pendingThread ? partitioned.pendingThread.groupKey : '';
    const sig = JSON.stringify({
      t: threads.map((th) => [th.groupKey, th.turns.map((u) => [u.userMsg.id || '', u.anchor.comment, u.replies.length, u.replies.map((r) => r.id || '').join(',')])]),
      p: pendingThreadKey,
      r: Boolean(state.running),
      w: Boolean(state.worktree && state.worktree.busy),
      a: state.activeId || '',
    });
    if (tl && typeof tl.querySelectorAll === 'function' && sig === lastInlineThreadStateSig) {
      // Still ensure pending streamEl stays mounted before actions row if needed.
      if (state.running && pendingThreadKey && streamEl) {
        const existingPendingHost = tl.querySelector('.inline-thread[data-thread-key="' + pendingThreadKey.replace(/["\\\\]/g, '\\\\$&') + '"]');
        if (existingPendingHost) mountStreamInThreadHost(existingPendingHost);
      }
      return;
    }
    lastInlineThreadStateSig = sig;
    activeInlineThreadStreamTarget = null;

    if (tl && typeof tl.querySelectorAll === 'function') {
      const ed = $('inlineCommentEditor');
      const olds = Array.from(tl.querySelectorAll('.inline-thread, .msg-inline-comments'));
      for (let i = 0; i < olds.length; i += 1) {
        const oldBox = olds[i];
        if (streamEl && isElementInside(oldBox, streamEl) && streamEl.parentNode === oldBox) {
          oldBox.removeChild(streamEl);
        }
        if (ed && isElementInside(oldBox, ed) && ed.parentNode === oldBox) {
          parkInlineCommentEditor();
        }
        if (oldBox.parentNode && typeof oldBox.parentNode.removeChild === 'function') {
          oldBox.parentNode.removeChild(oldBox);
        }
      }
    }
    if (!SUPPORTS_DOM_PATCH || threads.length === 0) return;

    const disableReply = Boolean(state.running || (state.worktree && state.worktree.busy));
    for (let i = 0; i < threads.length; i += 1) {
      const thread = threads[i];
      const anchor = thread.anchor;
      let targetEl = anchor.msgId ? findMessageContainerById(anchor.msgId) : null;
      if (!targetEl && anchor.targetKind !== 'swarm-row') continue;
      const turnsHtml = thread.turns.map((turn) => buildInlineThreadTurnHtml(turn)).join('');
      const replyBtnHtml = '<div class="inline-thread-actions">' +
        '<button type="button" class="inline-thread-reply-btn" data-thread-reply="true" data-thread-key="'+esc(thread.groupKey)+'" data-msg-id="'+esc(anchor.msgId || '')+'" data-comment-kind="'+esc(anchor.targetKind || 'message')+'" data-comment-task="'+esc(anchor.taskSlug || '')+'" data-comment-label="'+esc(anchor.label || 'Comment')+'" data-comment-quote="'+esc(anchor.quote || '')+'"'+(typeof anchor.blockIndex === 'number' ? ' data-block-index="'+esc(String(anchor.blockIndex))+'"' : '')+(disableReply ? ' disabled' : '')+'>Reply</button>' +
      '</div>';
      const box = parseSingleBlock(
        '<div class="inline-thread" data-thread-key="'+esc(thread.groupKey)+'" role="region" aria-label="Inline comment thread">' +
          turnsHtml +
          replyBtnHtml +
        '</div>'
      );
      if (!box) continue;
      mountNodeAtBlockAnchor(box, targetEl, anchor);
      if (pendingThreadKey && thread.groupKey === pendingThreadKey) {
        activeInlineThreadStreamTarget = box;
      }
    }
    if (state.running && activeInlineThreadStreamTarget && streamEl) {
      mountStreamInThreadHost(activeInlineThreadStreamTarget);
    }
  }

  function renderCommentTray(){
    const tray = $('commentTray');
    if (tray) { tray.hidden = true; tray.innerHTML = ''; }
  }

  function commitInlineComment(){
    if (!inlineCommentTarget) return;
    if (state.running || (state.worktree && state.worktree.busy)) return;
    const inp = $('inlineCommentInput');
    const text = inp ? String(inp.value || '').trim() : '';
    if (!text) {
      if (inp && typeof inp.focus === 'function') inp.focus();
      return;
    }
    inlineCommentSeq += 1;
    const anchor = {
      id: 'cmt-' + inlineCommentSeq + '-' + Date.now(),
      ...(inlineCommentTarget.msgId ? { msgId: inlineCommentTarget.msgId } : {}),
      targetKind: inlineCommentTarget.targetKind || 'message',
      ...(inlineCommentTarget.taskSlug ? { taskSlug: inlineCommentTarget.taskSlug } : {}),
      ...(typeof inlineCommentTarget.blockIndex === 'number' ? { blockIndex: inlineCommentTarget.blockIndex } : {}),
      label: inlineCommentTarget.label || 'Comment',
      ...(inlineCommentTarget.quote ? { quote: inlineCommentTarget.quote } : {}),
      comment: text,
    };
    const sid = state.activeId;
    const mdText = formatPendingCommentsMarkdown([anchor], '');
    closeInlineCommentEditor();
    hideFloatingCommentTriggers();
    forceFollowBottom = false;
    vscode.postMessage({
      type: 'send',
      sessionId: sid,
      text: mdText,
      attachments: [],
      commentAnchors: [anchor],
    });
  }

  function editCommentById(_commentId){}

  function removeCommentById(_commentId){}

  function formatMsgTimestamp(iso){
    if (!iso || typeof iso !== 'string') return null;
    const ms = Date.parse(iso);
    if (!Number.isFinite(ms)) return null;
    const d = new Date(ms);
    const now = new Date();
    const pad2 = (n) => (n < 10 ? '0' + n : String(n));
    const y = d.getFullYear();
    const m = pad2(d.getMonth() + 1);
    const day = pad2(d.getDate());
    const hh = pad2(d.getHours());
    const mm = pad2(d.getMinutes());
    const ss = pad2(d.getSeconds());
    const full = y + '/' + m + '/' + day + ' ' + hh + ':' + mm + ':' + ss;
    let label;
    if (y === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate()) {
      label = hh + ':' + mm;
    } else if (y === now.getFullYear()) {
      label = m + '/' + day + ' ' + hh + ':' + mm;
    } else {
      label = y + '/' + m + '/' + day + ' ' + hh + ':' + mm;
    }
    return { label, full };
  }

  function renderMsgTimeHtml(createdAt){
    const fmt = formatMsgTimestamp(createdAt);
    if (!fmt) return '';
    return '<time class="msg-time" datetime="' + esc(createdAt) + '" title="' + esc(fmt.full) + '">' + esc(fmt.label) + '</time>';
  }

  function renderAssistantMetaInnerHtml(badge, dur, msgId, idx, createdAt){
    const badgeHtml = badge && BADGE_MAP[badge]
      ? '<span class="badge badge-'+esc(badge)+'">'+esc(BADGE_MAP[badge])+'</span>'
      : '<span class="role-label">Assistant</span>';
    const timeHtml = renderMsgTimeHtml(createdAt);
    const durHtml = dur !== undefined ? '<span class="msg-dur">'+dur.toFixed(1)+'s</span>' : '';
    return badgeHtml+'<span class="msg-meta-right">'+timeHtml+durHtml+renderCommentMsgBtnHtml('message', msgId, idx, 'Comment on this response')+renderCopyMsgBtnHtml(msgId, idx)+'</span>';
  }

  function renderAssistantMetaHtml(badge, dur, msgId, idx, createdAt){
    return '<div class="msg-meta">'+renderAssistantMetaInnerHtml(badge, dur, msgId, idx, createdAt)+'</div>';
  }

  function parseHtmlToBlocks(html){
    if (!html) return [];
    if (!SUPPORTS_DOM_PATCH) return [html];
    const tmp = document.createElement('div');
    tmp.innerHTML = html;
    return Array.from(tmp.children).map((el) => el.outerHTML);
  }

  function parseSingleBlock(html){
    if (!html) return null;
    const tmp = document.createElement('div');
    tmp.innerHTML = html;
    return tmp.firstElementChild || null;
  }

  function patchElementChildrenByIndex(curParent, nextParent){
    const curKids = Array.from(curParent.children);
    const nextKids = Array.from(nextParent.children);
    let idx = 0;
    const common = Math.min(curKids.length, nextKids.length);
    while (idx < common && curKids[idx].outerHTML === nextKids[idx].outerHTML) idx += 1;
    for (let k = idx; k < nextKids.length; k += 1) {
      if (k < curKids.length) patchBlockElement(curKids[k], nextKids[k]);
      else curParent.appendChild(nextKids[k]);
    }
    while (curParent.children.length > nextKids.length) {
      curParent.removeChild(curParent.lastElementChild);
    }
  }

  function patchChildrenIncremental(curParent, nextParent){
    const curNodes = Array.from(curParent.childNodes);
    const nextNodes = Array.from(nextParent.childNodes);
    let prefix = 0;
    const minLen = Math.min(curNodes.length, nextNodes.length);
    while (prefix < minLen) {
      const c = curNodes[prefix], n = nextNodes[prefix];
      if (c.nodeType === 3 && n.nodeType === 3 && c.data === n.data) prefix += 1;
      else if (c.nodeType === 1 && n.nodeType === 1 && c.outerHTML === n.outerHTML) prefix += 1;
      else break;
    }
    let curEnd = curNodes.length, nextEnd = nextNodes.length;
    while (curEnd > prefix && nextEnd > prefix) {
      const c = curNodes[curEnd - 1], n = nextNodes[nextEnd - 1];
      if (c.nodeType === 3 && n.nodeType === 3 && c.data === n.data) { curEnd -= 1; nextEnd -= 1; }
      else if (c.nodeType === 1 && n.nodeType === 1 && c.outerHTML === n.outerHTML) { curEnd -= 1; nextEnd -= 1; }
      else break;
    }
    const anchor = curEnd < curNodes.length ? curNodes[curEnd] : null;
    let curIdx = prefix, nextIdx = prefix;
    while (curIdx < curEnd && nextIdx < nextEnd) {
      const c = curNodes[curIdx], n = nextNodes[nextIdx];
      if (c.nodeType === 3 && n.nodeType === 3) {
        const cd = c.data || '', nd = n.data || '';
        if (nd !== cd) {
          if (typeof c.appendData === 'function' && nd.startsWith(cd)) c.appendData(nd.slice(cd.length));
          else c.data = nd;
        }
        curIdx += 1; nextIdx += 1;
      } else if (c.nodeType === 1 && n.nodeType === 1 && c.tagName === n.tagName && c.className === n.className) {
        patchBlockElement(c, n);
        curIdx += 1; nextIdx += 1;
      } else {
        break;
      }
    }
    while (curIdx < curEnd) {
      curParent.removeChild(curNodes[curIdx]);
      curIdx += 1;
    }
    while (nextIdx < nextEnd) {
      curParent.insertBefore(nextNodes[nextIdx], anchor);
      nextIdx += 1;
    }
  }

  function syncElementAttributes(curEl, nextEl){
    if (!curEl || !nextEl || !curEl.attributes || !nextEl.attributes) return false;
    const curAttrs = Array.from(curEl.attributes);
    const nextAttrs = Array.from(nextEl.attributes);
    const nextMap = new Map();
    for (let i = 0; i < nextAttrs.length; i += 1) {
      nextMap.set(nextAttrs[i].name, nextAttrs[i].value);
    }
    for (let i = 0; i < curAttrs.length; i += 1) {
      const name = curAttrs[i].name;
      if (!nextMap.has(name)) curEl.removeAttribute(name);
    }
    nextMap.forEach((val, name) => {
      if (curEl.getAttribute(name) !== val) curEl.setAttribute(name, val);
    });
    return true;
  }

  function patchBlockElement(curNode, nextNode){
    if (!curNode || !nextNode) return;
    if (curNode.outerHTML === nextNode.outerHTML) return;
    if (curNode.tagName !== nextNode.tagName || curNode.className !== nextNode.className) {
      if (curNode.parentNode) curNode.parentNode.replaceChild(nextNode, curNode);
      return;
    }
    if (curNode.className === 'code-wrap') {
      syncElementAttributes(curNode, nextNode);
      const curHead = curNode.children[0], nextHead = nextNode.children[0];
      const curLang = curHead && curHead.children[0], nextLang = nextHead && nextHead.children[0];
      if (curLang && nextLang && curLang.textContent !== nextLang.textContent) {
        curLang.textContent = nextLang.textContent;
      }
      const curPre = curNode.children[1], nextPre = nextNode.children[1];
      const curCode = curPre && curPre.children[0], nextCode = nextPre && nextPre.children[0];
      if (!curPre || !nextPre || !curCode || !nextCode || curPre.tagName !== 'PRE' || nextPre.tagName !== 'PRE') {
        if (curNode.parentNode) curNode.parentNode.replaceChild(nextNode, curNode);
        return;
      }
      syncElementAttributes(curCode, nextCode);
      const nextText = nextCode.textContent || '', curText = curCode.textContent || '';
      if (nextText !== curText) {
        if (curCode.childNodes.length === 1 && curCode.firstChild && curCode.firstChild.nodeType === 3 && typeof curCode.firstChild.appendData === 'function' && nextText.startsWith(curText)) {
          curCode.firstChild.appendData(nextText.slice(curText.length));
        } else {
          curCode.textContent = nextText;
        }
      }
      return;
    }
    if (curNode.className === 'mermaid-wrap') {
      if (curNode.parentNode) curNode.parentNode.replaceChild(nextNode, curNode);
      return;
    }
    if (curNode.className === 'table-wrap') {
      syncElementAttributes(curNode, nextNode);
      const curTable = curNode.children[0], nextTable = nextNode.children[0];
      if (!curTable || !nextTable || curTable.tagName !== 'TABLE' || nextTable.tagName !== 'TABLE') {
        if (curNode.parentNode) curNode.parentNode.replaceChild(nextNode, curNode);
        return;
      }
      syncElementAttributes(curTable, nextTable);
      const curHead = curTable.children[0], curBody = curTable.children[1];
      const nextHead = nextTable.children[0], nextBody = nextTable.children[1];
      if (curHead && nextHead && curHead.outerHTML !== nextHead.outerHTML) curTable.replaceChild(nextHead, curHead);
      if (!curBody || !nextBody || curBody.tagName !== 'TBODY' || nextBody.tagName !== 'TBODY') {
        if (curNode.parentNode) curNode.parentNode.replaceChild(nextNode, curNode);
        return;
      }
      syncElementAttributes(curBody, nextBody);
      patchElementChildrenByIndex(curBody, nextBody);
      return;
    }
    if (curNode.tagName === 'OL' || curNode.tagName === 'UL') {
      syncElementAttributes(curNode, nextNode);
      patchElementChildrenByIndex(curNode, nextNode);
      return;
    }
    if (curNode.tagName === 'TR' || curNode.tagName === 'TBODY') {
      syncElementAttributes(curNode, nextNode);
      patchElementChildrenByIndex(curNode, nextNode);
      return;
    }
    if (!syncElementAttributes(curNode, nextNode)) {
      if (curNode.parentNode) curNode.parentNode.replaceChild(nextNode, curNode);
      return;
    }
    patchChildrenIncremental(curNode, nextNode);
  }

  function hasPendingStreamContent(){
    return pendingStreamBlocks.length > 0 || Boolean(pendingStreamHtml);
  }

  function syncStreamAwaitingBody(hasContent){
    if (!streamEl) return;
    const nextCls = hasContent ? 'msg assistant pending' : 'msg assistant pending is-awaiting-body';
    if (streamEl.className !== nextCls) streamEl.className = nextCls;
  }

  function parkMonitor(){
    const mon = $('monitor');
    const host = $('monitorHost');
    if (!mon) return;
    if (host) {
      if (mon.parentNode === host) return;
      if (mon.parentNode && typeof mon.parentNode.removeChild === 'function') {
        mon.parentNode.removeChild(mon);
      }
      if (typeof host.appendChild === 'function') {
        const already = Array.isArray(host.children) && host.children.indexOf(mon) !== -1;
        if (!already) host.appendChild(mon);
      }
      return;
    }
    if (mon.parentNode && typeof mon.parentNode.removeChild === 'function') {
      mon.parentNode.removeChild(mon);
    }
  }

  function mountMonitorInStream(){
    const mon = $('monitor');
    if (!mon || !streamEl) return;
    if (mon.parentNode === streamEl) return;
    if (mon.parentNode && typeof mon.parentNode.removeChild === 'function') {
      mon.parentNode.removeChild(mon);
    }
    if (typeof streamEl.appendChild === 'function') {
      const already = Array.isArray(streamEl.children) && streamEl.children.indexOf(mon) !== -1;
      if (!already) streamEl.appendChild(mon);
    }
  }

  function getPendingPillText(hasContent, isQuiet){
    if (isQuiet) return 'No response';
    if (hasContent) return 'Receiving';
    if (state.runningBadge === 'cli') return 'Running';
    return /Wave|Plan|Requirements|計画|要件|再分割/.test(monLabel || '') ? 'Planning' : 'Thinking';
  }

  function syncPendingPill(hasContent, isQuietOverride){
    if (!streamStatusEl) return;
    const quiet = isQuietOverride !== undefined ? Boolean(isQuietOverride) : monQuiet;
    streamStatusEl.textContent = getPendingPillText(hasContent, quiet);
    if (quiet) {
      streamStatusEl.className = 'pending-pill is-quiet';
      if (streamStatusEl.setAttribute) streamStatusEl.setAttribute('title', 'No new output for at least 5 minutes. External status unknown.');
    } else {
      streamStatusEl.className = hasContent ? 'pending-pill is-streaming' : 'pending-pill is-thinking';
      if (streamStatusEl.removeAttribute) streamStatusEl.removeAttribute('title');
      else if (streamStatusEl.setAttribute) streamStatusEl.setAttribute('title', '');
      syncSpinnerPhase(streamStatusEl);
    }
  }

  function patchStreamBody(bodyEl, nextBlocks){
    if (!bodyEl) return;
    if (!nextBlocks.length) {
      while (bodyEl.firstChild) bodyEl.removeChild(bodyEl.firstChild);
      renderedStreamBlocks = [];
      return;
    }
    if (renderedStreamBlocks.length === 0) {
      while (bodyEl.firstChild) bodyEl.removeChild(bodyEl.firstChild);
    }
    let prefixLen = 0;
    const commonLen = Math.min(renderedStreamBlocks.length, nextBlocks.length, bodyEl.children.length);
    while (prefixLen < commonLen && renderedStreamBlocks[prefixLen] === nextBlocks[prefixLen]) prefixLen += 1;
    for (let idx = prefixLen; idx < nextBlocks.length; idx += 1) {
      const nextNode = parseSingleBlock(nextBlocks[idx]);
      if (!nextNode) continue;
      if (idx < bodyEl.children.length) patchBlockElement(bodyEl.children[idx], nextNode);
      else bodyEl.appendChild(nextNode);
    }
    while (bodyEl.children.length > nextBlocks.length) {
      bodyEl.removeChild(bodyEl.lastElementChild);
    }
    renderedStreamBlocks = nextBlocks.slice();
  }

  function renderSentAttachmentHtml(a){
    const safePath = esc(a.path || '');
    const safeLabel = esc(a.label || '');
    const isVid = isVideoAtt(a);
    const hasSafeSrc = isSafeMediaSrc(a.previewUri);
    if (a.isImage && hasSafeSrc) {
      const safeSrc = esc(a.previewUri);
      return '<div class="msg-att-card is-image">' +
        '<button type="button" class="msg-img-btn" data-preview-kind="image" data-preview-src="'+safeSrc+'" data-file="'+safePath+'" data-preview-label="'+safeLabel+'" aria-label="Enlarge image: '+safeLabel+'">' +
          '<img class="msg-att-img" src="'+safeSrc+'" alt="'+safeLabel+'" loading="lazy" decoding="async" />' +
        '</button>' +
        '<div class="media-error-fallback" hidden>Image could not load. <button type="button" class="btn media-open-ext-btn" data-file="'+safePath+'">Open in VS Code</button></div>' +
        '<a href="#" class="att-pill file-link" data-file="'+safePath+'" data-kind="image">🖼 '+safeLabel+'</a>' +
      '</div>';
    }
    if (isVid && hasSafeSrc) {
      const safeSrc = esc(a.previewUri);
      return '<div class="msg-att-card is-video">' +
        '<video class="msg-video-player" controls preload="metadata" playsinline src="'+safeSrc+'"></video>' +
        '<div class="media-error-fallback" hidden>Preview unavailable for this video format. <button type="button" class="btn media-open-ext-btn" data-file="'+safePath+'">Open externally</button></div>' +
        '<div class="msg-att-actions">' +
          '<button type="button" class="btn msg-video-zoom-btn" data-preview-kind="video" data-preview-src="'+safeSrc+'" data-file="'+safePath+'" data-preview-label="'+safeLabel+'" aria-label="Enlarge video: '+safeLabel+'">⤢ Enlarge</button>' +
          '<a href="#" class="att-pill file-link" data-file="'+safePath+'" data-kind="video">🎬 '+safeLabel+'</a>' +
        '</div>' +
      '</div>';
    }
    const kindAttr = a.isImage ? ' data-kind="image"' : isVid ? ' data-kind="video"' : '';
    const icon = a.isImage ? '🖼 ' : isVid ? '🎬 ' : '📄 ';
    return '<a href="#" class="att-pill file-link" data-file="'+safePath+'"'+kindAttr+'>'+icon+safeLabel+'</a>';
  }

  function renderSuggestedActionsHtml(m){
    if (!m || m.role !== 'assistant') return '';
    const hasSuggested = Array.isArray(m.suggestedCommands) && m.suggestedCommands.length > 0;
    const revertSlug = typeof m.revertSlug === 'string' && m.revertSlug ? m.revertSlug : '';
    if (!hasSuggested && !revertSlug) return '';
    const disabledAttr = state.running ? ' disabled' : '';
    const btns = hasSuggested ? m.suggestedCommands.map((item) => {
      if (!item || typeof item.command !== 'string' || !item.command) return '';
      const cmd = esc(item.command);
      const label = esc(item.label || item.command);
      const cls = item.destructive ? 'suggested-cmd-btn is-destructive' : 'suggested-cmd-btn';
      return '<button type="button" class="'+cls+'" data-cmd="'+cmd+'" title="Click to run"'+disabledAttr+'>'+label+'</button>';
    }).filter(Boolean) : [];
    if (revertSlug) {
      const safeSlug = esc(revertSlug);
      btns.push('<button type="button" class="suggested-cmd-btn is-destructive revert-prompt-btn" data-revert-slug="'+safeSlug+'" title="Enter a reason and run /revert"'+disabledAttr+'>↩ /revert '+safeSlug+'</button>');
    }
    return btns.length > 0 ? '<div class="msg-suggested-actions">'+btns.join('')+'</div>' : '';
  }

  function renderTaskGuardActionsHtml(m){
    if (!m || m.role !== 'assistant' || !m.taskGuardView || !m.taskGuardView.stillOwnedByOther) return '';
    const gv = m.taskGuardView;
    const btns = [];
    if (gv.ownerExists && gv.ownerSessionId) {
      const sid = esc(gv.ownerSessionId);
      const titleText = esc(gv.ownerSessionTitle || gv.ownerSessionId);
      btns.push('<button type="button" class="task-guard-btn" data-guard-action="switch" data-owner-session-id="'+sid+'" title="Switch to owning session ('+titleText+')">Switch session</button>');
    }
    if (gv.slug) {
      const slug = esc(gv.slug);
      const pendingCmd = esc(gv.pendingCommand || '');
      const ownerRunning = Boolean(gv.ownerRunning);
      const disabledAttr = (state.running || ownerRunning) ? ' disabled' : '';
      const adoptTitle = ownerRunning
        ? 'Cannot take over while the owning session is running'
        : 'Transfer ownership to this session';
      btns.push('<button type="button" class="task-guard-btn is-adopt" data-guard-action="adopt" data-slug="'+slug+'" data-pending-cmd="'+pendingCmd+'" data-owner-running="'+(ownerRunning ? 'true' : 'false')+'" title="'+esc(adoptTitle)+'"'+disabledAttr+'>Take over here</button>');
    }
    return btns.length > 0 ? '<div class="msg-task-guard-actions">'+btns.join('')+'</div>' : '';
  }

  function inspectionTask(ins){
    if(!ins||!ins.inspectionId||ins.targetScope!=='session_worktree')return '';
    const ids=new Set((state.orchestratorQueue?.pendingHumanDecisions||[])
      .filter(r=>r.sourceChatId===state.activeId&&r.workOrderId!=='workspace'&&
        String(ins.question||'').split(/[^a-zA-Z0-9_-]+/).includes(r.workOrderId)).map(r=>r.workOrderId));
    return ids.size===1?[...ids][0]:'';
  }
  function hasInputReport(ins){
    return ins.hasInputProposal||/file list|target files|ファイルリスト|対象ファイル|worker inputs/i.test(ins.question||'');
  }
  function inputProposal(){
    const draft=$('promptInput').value.trim();
    if(state.running||pendingAttachments.length||!/(approve|proceed|adopt|option [1-9]|採用|進めて|承認|お願い|選択肢|案[1-9１-９])/i.test(draft))return;
    const proposals=(state.messages||[]).flatMap(m=>m.inspectionViews||[]).filter(ins=>inspectionTask(ins)&&hasInputReport(ins));
    const tasks=new Set(proposals.map(inspectionTask));
    const matches=proposals.filter(ins=>tasks.size===1||draft.split(/[^a-zA-Z0-9_-]+/).includes(inspectionTask(ins)));
    if(matches.length===1)return matches[0];
    const structured=matches.filter(ins=>ins.hasInputProposal);
    if(structured.length===1)return structured[0];
  }
  function updateInputDecision(){
    const btn=$('inputDecision');
    if(btn)btn.hidden=!inputProposal();
  }
  function proposeInput(task,id){
    const messages=state.messages||[];
    const index=messages.findIndex(m=>m.inspectionViews?.some(ins=>ins.inspectionId===id));
    const previous=index>0?messages[index-1]:null;
    const prior=previous?.role==='user'&&/(adopt|option [1-9]|採用|選択肢|案[1-9１-９])/i.test(previous.markdown||'')?previous.markdown:'';
    vscode.postMessage({type:'answerPdmRequest',sessionId:state.activeId,task,inspectionId:id,draft:$('promptInput').value.trim()||prior});
  }
  function renderInspectionsHtml(m){
    if (m.role !== 'assistant' || !Array.isArray(m.inspectionViews) || !m.inspectionViews.length) return '';
    return '<div class="inspection-list">'+m.inspectionViews.map((ins) => {
      const scopeLabel = ins.targetScope === 'session_worktree' && ins.worktreeId ? ins.worktreeId : 'main';
      const refs = Array.isArray(ins.evidenceRefs) ? ins.evidenceRefs : [];
      const confBadge = ins.confidence ? '<span class="inspection-badge">Confidence '+esc(ins.confidence)+'</span>' : '';
      const countBadge = '<span class="inspection-badge">References '+refs.length+'</span>';
      const refLinks = refs.map((r) => {
        const noteAttr = r.note ? ' title="'+esc(r.note)+'"' : '';
        return '<a href="#" class="att-pill file-link" data-file="'+esc(r.path)+'"'+noteAttr+'>📄 '+esc(r.path)+'</a>';
      }).join('');
      const reportLink = ins.reportRelPath
        ? '<a href="#" class="att-pill file-link" data-file="'+esc(ins.reportRelPath)+'">Open full report</a>'
        : '';
      const refsRow = (refLinks || reportLink) ? '<div class="inspection-refs">'+refLinks+reportLink+'</div>' : '';
      const qLine = ins.question ? '<div class="inspection-question">Question: '+esc(ins.question)+'</div>' : '';
      const request = /^qc_[a-f0-9]{32}$/.test(ins.qualityChangeId || '')
        ? '<button type="button" class="suggested-cmd-btn" data-quality-change="'+esc(ins.qualityChangeId)+'">Review quality request</button>'
        : '';
      const task=inspectionTask(ins);
      const use=task&&hasInputReport(ins)
        ? '<button type="button" class="suggested-cmd-btn" data-input-task="'+esc(task)+'" data-input-id="'+esc(ins.inspectionId)+'">Answer using findings · '+esc(task)+'</button>' : '';
      return request + use + '<details class="inspection-card" data-inspection-id="'+esc(ins.inspectionId || '')+'">'
        + '<summary class="inspection-summary"><span>🔍 Inspection evidence</span><span class="inspection-badge">'+esc(scopeLabel)+'</span>'+countBadge+confBadge+(ins.observedModel ? '<span class="inspection-badge">Model used '+esc(ins.observedModel)+'</span>' : '')+'</summary>'
        + '<div class="inspection-body">'+qLine+(ins.humanReportHtml || '')+refsRow+'</div>'
        + '</details>';
    }).join('')+'</div>';
  }

  const ORCH_REPORT_PREFIX_RE = /^(?:✅ Automatic run complete|⏸ (?:Awaiting worktree review|Tier 3 approval required|Design approval required)|❌ Automatic run |✅ 自動実行完了|⏸ (?:Worktree 確認待ち|Tier 3 人間承認待ち|設計承認待ち)|❌ 自動実行で)/;
  function isOrchestratorReportMessage(m){
    if (!m || m.role !== 'assistant') return false;
    if (m.orchestratorReport && typeof m.orchestratorReport === 'object') return true;
    return m.providerBadge === 'cli' && ORCH_REPORT_PREFIX_RE.test(String(m.markdown || ''));
  }

  function partitionTimelineMessages(msgs){
    const list = Array.isArray(msgs) ? msgs : [];
    const mainAssistantIds = new Set();
    const entries = [];
    const inlineThreads = [];
    const threadByKey = new Map();
    let pendingThread = null;

    let i = 0;
    while (i < list.length) {
      const m = list[i];
      if (!m) { i += 1; continue; }
      const firstAnchor = m.role === 'user' && Array.isArray(m.commentAnchors) && m.commentAnchors.length > 0 ? m.commentAnchors[0] : null;
      const canThread = Boolean(
        firstAnchor &&
        firstAnchor.comment &&
        ((firstAnchor.msgId && mainAssistantIds.has(firstAnchor.msgId)) || firstAnchor.targetKind === 'swarm-row')
      );
      if (canThread) {
        const groupKey = getThreadGroupKey(firstAnchor);
        let thread = threadByKey.get(groupKey);
        if (!thread) {
          thread = { groupKey, anchor: firstAnchor, turns: [] };
          threadByKey.set(groupKey, thread);
          inlineThreads.push(thread);
        }
        const replies = [];
        let j = i + 1;
        while (j < list.length) {
          const rm = list[j];
          if (!rm) { j += 1; continue; }
          if (rm.role === 'user') break;
          replies.push(rm);
          j += 1;
        }
        thread.turns.push({ userMsg: m, anchor: firstAnchor, replies });
        if (j === list.length && replies.length === 0) {
          pendingThread = thread;
        }
        i = j;
        continue;
      }
      if (isOrchestratorReportMessage(m) && entries.length > 0) {
        const prev = entries[entries.length - 1];
        if (prev && prev.msg && prev.msg.role === 'assistant' && !isOrchestratorReportMessage(prev.msg)) {
          prev.continuations.push({ msg: m, idx: i });
          if (m.id) mainAssistantIds.add(m.id);
          i += 1;
          continue;
        }
      }
      entries.push({ msg: m, idx: i, continuations: [] });
      if (m.role === 'assistant' && m.id) mainAssistantIds.add(m.id);
      i += 1;
    }
    return { entries, inlineThreads, pendingThread };
  }

  function buildTimelineEntries(msgs){
    return partitionTimelineMessages(msgs).entries;
  }

  function decisionHistory(rep){
    const queue = state.orchestratorQueue;
    return rep?.stage === 'AWAITING_HUMAN_APPROVAL' && !!rep.itemId &&
      !queue?.lastError && Array.isArray(queue?.pendingHumanDecisions) &&
      !queue.pendingHumanDecisions.some(request => request.id === rep.itemId);
  }
  function renderContinuationsHtml(continuations){
    if (!Array.isArray(continuations) || !continuations.length) return '';
    return '<div class="msg-continuations">'+continuations.map((c) => {
      const cm = c.msg;
      const cidx = c.idx;
      const cId = cm.id || ('idx-' + cidx);
      const rep = cm.orchestratorReport || null;
      const isErr = rep ? rep.status === 'error' : String(cm.markdown || '').startsWith('❌');
      const history = decisionHistory(rep);
      const cls = history ? 'msg-continuation-item is-history' : isErr ? 'msg-continuation-item is-error' : 'msg-continuation-item is-done';
      const labelText = history ? 'Decision history · ' + rep.slug : rep && rep.slug ? ((rep.stage === 'AWAITING_HUMAN_APPROVAL' ? 'Decision pending' : rep.stage === 'AWAITING_MERGE_APPROVAL' ? 'Merge status' : isErr ? 'Needs attention' : 'Completion report') + ' · ' + rep.slug) : 'Task completion report';
      const timeHtml = renderMsgTimeHtml(cm.createdAt);
      const bodyHtml = Array.isArray(cm.blocks) ? cm.blocks.join('\\n') : (cm.html || '<p>'+esc(cm.markdown)+'</p>');
      const headHtml = '<div class="msg-continuation-head">' +
        '<span class="msg-continuation-head-left"><span class="msg-continuation-label">'+esc(labelText)+'</span>'+timeHtml+'</span>' +
        '<span class="msg-meta-right">'+renderCommentMsgBtnHtml('report', cId, cidx, 'Comment on this report')+renderCopyMsgBtnHtml(cId, cidx)+'</span>' +
      '</div>';
      return '<div class="'+cls+'" data-msg-id="'+esc(cId)+'" data-msg-idx="'+esc(String(cidx))+'">'+headHtml+(history ? '<details><summary>Show original request</summary>' : '')+'<div class="msg-body">'+bodyHtml+'</div>'+(history ? '</details>' : '')+'</div>';
    }).join('')+'</div>';
  }

  function renderUserCommentRefsHtml(m){
    if (!m || m.role !== 'user' || !Array.isArray(m.commentAnchors) || m.commentAnchors.length === 0) return '';
    const chips = m.commentAnchors.map((a) => {
      if (!a) return '';
      const taskSlug = a.taskSlug || inferTaskSlug('', a.label, a.quote);
      const shortLabel = formatShortCommentLabel(a.label, taskSlug);
      const attr = a.msgId
        ? ('data-jump-msg-id="'+esc(a.msgId)+'"')
        : (a.targetKind === 'swarm-row' ? 'data-jump-swarm="true"' : '');
      const taskHtml = taskSlug ? '<span class="cmt-task-pill">'+esc(taskSlug)+'</span>' : '';
      return '<button type="button" class="user-ref-chip" '+attr+' title="Go to the referenced response or row">' +
        '<span class="user-ref-chip-arrow">↑</span>' + taskHtml + (shortLabel ? ('<span>'+esc(shortLabel)+'</span>') : '') +
      '</button>';
    }).filter(Boolean).join('');
    return chips ? '<div class="user-comment-refs" aria-label="Comment references">'+chips+'</div>' : '';
  }

  function buildMessageInnerHtml(m, idx, continuations){
    if (m.role === 'system') return '<span>'+esc(m.markdown)+'</span>';
    const msgId = m.id || ('idx-' + idx);
    const userTimeHtml = renderMsgTimeHtml(m.createdAt);
    const meta = m.role === 'user'
      ? (userTimeHtml
          ? '<div class="msg-meta msg-meta-user"><span class="role-label">You</span><span class="msg-meta-right">'+userTimeHtml+renderCopyMsgBtnHtml(msgId, idx)+'</span></div>'
          : '<div class="msg-meta msg-meta-user"><span class="role-label">You</span>'+renderCopyMsgBtnHtml(msgId, idx)+'</div>')
      : renderAssistantMetaHtml(m.providerBadge, m.durationSec, msgId, idx, m.createdAt);
    const refStrip = renderUserCommentRefsHtml(m);
    const bodyHtml = Array.isArray(m.blocks) ? m.blocks.join('\\n') : (m.html || '<p>'+esc(m.markdown)+'</p>');
    const body = '<div class="msg-body">'+bodyHtml+'</div>';
    const atts = (m.role === 'user' || m.role === 'assistant') && Array.isArray(m.attachments) && m.attachments.length
      ? '<div class="msg-atts">'+m.attachments.map((a) => renderSentAttachmentHtml(a)).join('')+'</div>'
      : '';
    const inspections = renderInspectionsHtml(m);
    const suggested = renderSuggestedActionsHtml(m);
    const taskGuard = renderTaskGuardActionsHtml(m);
    const err = m.error ? '<div class="errbox">'+esc(m.error)+'</div>' : '';
    const contHtml = renderContinuationsHtml(continuations);
    return meta+refStrip+body+atts+inspections+suggested+taskGuard+err+renderStepsHtml(msgId, m.activities, m.durationSec)+contHtml;
  }

  function createMessageNode(m, idx, continuations){
    const el = document.createElement('div');
    el.className = m.role === 'system' ? 'msg system' : ('msg ' + (m.role === 'user' ? 'user' : 'assistant'));
    if (m.role !== 'system' && el.setAttribute) {
      el.setAttribute('data-msg-id', m.id || ('idx-' + idx));
      el.setAttribute('data-msg-idx', String(idx));
    }
    el.innerHTML = buildMessageInnerHtml(m, idx, continuations);
    return el;
  }

  function messageSig(m, idx){
    return JSON.stringify({
      id: m.id || ('idx-' + idx),
      role: m.role || '',
      markdown: m.markdown || '',
      html: m.html || '',
      blocks: Array.isArray(m.blocks) ? m.blocks : null,
      providerBadge: m.providerBadge || null,
      createdAt: m.createdAt || null,
      durationSec: m.durationSec !== undefined ? m.durationSec : null,
      error: m.error || null,
      attachments: m.attachments || null,
      activities: m.activities || null,
      suggestedCommands: Array.isArray(m.suggestedCommands) ? m.suggestedCommands : null,
      revertSlug: m.revertSlug || null,
      taskGuardView: m.taskGuardView || null,
      inspectionViews: Array.isArray(m.inspectionViews) ? m.inspectionViews : null,
      inputTasks: Array.isArray(m.inspectionViews) ? m.inspectionViews.map(inspectionTask) : null,
      commentAnchors: Array.isArray(m.commentAnchors) ? m.commentAnchors : null,
      orchestratorReport: m.orchestratorReport || null,
    });
  }

  function entrySig(entry){
    if (!entry.continuations || !entry.continuations.length) return messageSig(entry.msg, entry.idx);
    return JSON.stringify({
      base: messageSig(entry.msg, entry.idx),
      cont: entry.continuations.map((c) => [messageSig(c.msg, c.idx), decisionHistory(c.msg.orchestratorReport)]),
    });
  }

  function createPendingStreamNode(){
    const el = document.createElement('div');
    const hasContent = hasPendingStreamContent();
    el.className = hasContent ? 'msg assistant pending' : 'msg assistant pending is-awaiting-body';
    if (el.setAttribute) {
      el.setAttribute('data-pending', 'true');
      el.setAttribute('aria-busy', 'true');
    }
    const metaWrap = document.createElement('div');
    metaWrap.className = 'msg-meta';
    const badgeKey = state.runningBadge || 'antigravity';
    const badgeSpan = document.createElement('span');
    badgeSpan.className = 'badge badge-' + badgeKey;
    badgeSpan.textContent = BADGE_MAP[badgeKey] || 'Antigravity';
    const pill = document.createElement('span');
    streamStatusEl = pill;
    syncPendingPill(hasContent);
    metaWrap.appendChild(badgeSpan);
    metaWrap.appendChild(pill);
    const bodyEl = document.createElement('div');
    bodyEl.className = 'msg-body';
    el.appendChild(metaWrap);
    el.appendChild(bodyEl);
    streamEl = el;
    streamBadgeEl = badgeSpan;
    streamStatusEl = pill;
    streamBodyEl = bodyEl;
    renderedStreamBlocks = [];
    if (!SUPPORTS_DOM_PATCH) {
      bodyEl.innerHTML = pendingStreamHtml || '';
    } else {
      patchStreamBody(bodyEl, pendingStreamBlocks);
    }
    return el;
  }

  function applyPendingStreamToDom(){
    if (!streamBodyEl) return;
    const tl = $('timeline');
    const prevTop = tl.scrollTop;
    const follow = syncTimelinePinBeforeMutation();
    const hasContent = hasPendingStreamContent();
    if (!SUPPORTS_DOM_PATCH) {
      streamBodyEl.innerHTML = pendingStreamHtml || '';
    } else {
      patchStreamBody(streamBodyEl, pendingStreamBlocks);
    }
    syncStreamAwaitingBody(hasContent);
    syncPendingPill(hasContent);
    if (follow) {
      pinTimelineToBottom();
      schedulePostLayoutPin();
    } else {
      tl.scrollTop = prevTop;
      lastKnownScrollTop = tl.scrollTop;
      timelinePinned = false;
    }
  }

  function parkSwarmPanel(){
    const panel = $('swarmPanel');
    const host = $('swarmHost');
    if (!panel || !host) return;
    if (panel.parentNode === host) return;
    if (panel.parentNode && typeof panel.parentNode.removeChild === 'function') {
      panel.parentNode.removeChild(panel);
    }
    if (typeof host.appendChild === 'function') {
      const already = Array.isArray(host.children) && host.children.indexOf(panel) !== -1;
      if (!already) host.appendChild(panel);
    }
  }

  function setSwarmPanelMode(panel, embedded){
    if (!panel || !panel.classList) return;
    if (embedded) {
      panel.classList.add('is-embedded');
      panel.classList.remove('is-standalone');
    } else {
      panel.classList.add('is-standalone');
      panel.classList.remove('is-embedded');
    }
  }

  function findMsgBodyChild(msgEl){
    if (!msgEl) return null;
    if (typeof msgEl.querySelector === 'function') {
      const b = msgEl.querySelector('.msg-body');
      if (b && b.parentNode === msgEl) return b;
    }
    const kids = msgEl.children;
    if (kids && kids.length) {
      for (let i = 0; i < kids.length; i += 1) {
        const ch = kids[i];
        if (ch && ch.classList && typeof ch.classList.contains === 'function' && ch.classList.contains('msg-body')) return ch;
      }
    }
    return null;
  }

  function mountPanelBeforeMsgBody(panel, msgEl){
    if (!panel || !msgEl) return false;
    const bodyEl = findMsgBodyChild(msgEl);
    if (panel.parentNode === msgEl && (!bodyEl || panel.nextSibling === bodyEl)) return true;
    if (panel.parentNode && typeof panel.parentNode.removeChild === 'function') {
      panel.parentNode.removeChild(panel);
    }
    if (bodyEl && typeof msgEl.insertBefore === 'function') {
      msgEl.insertBefore(panel, bodyEl);
      return true;
    }
    if (typeof msgEl.appendChild === 'function') {
      const already = Array.isArray(msgEl.children) && msgEl.children.indexOf(panel) !== -1;
      if (!already) msgEl.appendChild(panel);
      return true;
    }
    return false;
  }

  function buildSwarmSummaryCardHtml(opts){
    const telemetry = opts.telemetry;
    const items = Array.isArray(opts.items) ? opts.items : [];
    const tasks = telemetry && Array.isArray(telemetry.taskSummaries) ? telemetry.taskSummaries : [];
    const holders = telemetry && Array.isArray(telemetry.activeBallHolders) ? telemetry.activeBallHolders : [];
    const totals = telemetry && telemetry.totals && typeof telemetry.totals === 'object' ? telemetry.totals : null;
    const lastError = opts.lastError ? String(opts.lastError) : '';
    const queueEnabled = opts.queueEnabled;
    const pendingHumanDecisions = Array.isArray(opts.pendingHumanDecisions) ? opts.pendingHumanDecisions : [];

    const slugSet = new Set();
    const cancelledSlugs = new Set();
    let doneCount = 0;
    let activeCount = 0;
    let waitingCount = pendingHumanDecisions.length;
    const waits = [];
    let errorCount = 0;
    let firstApprovalSlug = '';
    let firstRetrySlug = '';
    const actionablePills = [];
    if (pendingHumanDecisions.length > 0) {
      actionablePills.push({ slug: 'Human decision pending', label: String(pendingHumanDecisions.length), cls: 'is-error' });
    }

    const holderBySlug = new Map();
    for (let i = 0; i < holders.length; i += 1) {
      const h = holders[i];
      const wid = h && h.workOrderId ? String(h.workOrderId) : '';
      if (wid && !holderBySlug.has(wid)) holderBySlug.set(wid, h);
    }
    const activeLabelForHolder = (h) => {
      const st = h && h.stage ? String(h.stage) : '';
      if (st === 'review_diff' || st === 'review_product') return 'Reviewing';
      if (st === 'verify_unit' || st === 'verify_integration' || st === 'e2e') return 'Testing';
      if (st === 'scout' || st === 'coord_inspect') return 'Investigating';
      if (st === 'merge') return 'Integrating';
      return 'Implementing';
    };

    for (let i = 0; i < items.length; i += 1) {
      const it = items[i];
      if (!it || !it.slug) continue;
      const slug = String(it.slug);
      const stage = String(it.stage || '');
      const meta = getOrchStageMeta(stage);
      if (meta.group === 'cancelled') {
        cancelledSlugs.add(slug);
        continue;
      }
      slugSet.add(slug);
      const liveHolder = holderBySlug.get(slug) || null;
      const isItemActive = isOrchExecuting(it, opts.queue, liveHolder);
      if (isItemActive) {
        activeCount += 1;
        actionablePills.push({
          slug,
          label: liveHolder ? activeLabelForHolder(liveHolder) : (meta.group === 'active' ? meta.label : 'Running'),
          cls: 'is-active',
        });
        continue;
      }
      if (meta.group === 'done') doneCount += 1;
      else if (meta.group === 'queued') {
        waits.push({ slug, ...queueWait(it, opts.queue) });
      } else if (meta.group === 'waiting') {
        waitingCount += 1;
        if ((stage === 'AWAITING_DESIGN_APPROVAL' || stage === 'AWAITING_MERGE_APPROVAL') && !firstApprovalSlug) {
          firstApprovalSlug = slug;
        }
      } else if (meta.group === 'error') {
        errorCount += 1;
        if (!firstRetrySlug) firstRetrySlug = slug;
      }
      if (meta.group === 'waiting' || meta.group === 'error') {
        actionablePills.push({ slug, label: meta.label, cls: meta.cls });
      }
    }
    for (let i = 0; i < tasks.length; i += 1) {
      const tk = tasks[i];
      const slug = tk && tk.workOrderId ? String(tk.workOrderId) : '';
      if (!slug || slug === 'repo-main' || slugSet.has(slug) || cancelledSlugs.has(slug)) continue;
      slugSet.add(slug);
      const st = String(tk.status || '');
      if (st === 'PASSED') doneCount += 1;
      else if (st === 'RUNNING') { activeCount += 1; actionablePills.push({ slug, label: 'Running', cls: 'is-active' }); }
      else if (st === 'FAILED' || st === 'HALTED' || st === 'BLOCKED') { errorCount += 1; actionablePills.push({ slug, label: st === 'BLOCKED' ? 'Blocked' : 'Failed', cls: 'is-error' }); }
    }
    const totalCount = Math.max(slugSet.size, doneCount + activeCount + waitingCount + errorCount);
    const isRunning = holders.length > 0 || activeCount > 0;
    const isError = !isRunning && (Boolean(lastError) || errorCount > 0);
    const isWaiting = !isRunning && !isError && (waitingCount > 0 || waits.length > 0);
    const cardStateCls = isRunning ? 'is-active' : isError ? 'is-error' : isWaiting ? 'is-waiting' : 'is-done';

    let metaText = '';
    if (isRunning) {
      const holder = holders[0];
      const holderPart = holder ? (' · ' + (holder.actor || '') + ':' + (holder.stage || '') + ' (' + (holder.workOrderId || '') + ')') : '';
      metaText = 'Running' + (activeCount ? ' ' + activeCount : '') + ' · ' + doneCount + '/' + Math.max(1, totalCount) + ' Done' + holderPart;
    } else if (isWaiting) {
      if (waitingCount) metaText = (firstApprovalSlug ? 'Awaiting approval ' : pendingHumanDecisions.length ? 'Decision pending ' : 'On hold ') + waitingCount + ' · ' + doneCount + '/' + Math.max(1, totalCount) + ' Done';
    } else if (isError) {
      metaText = lastError ? ('Error: ' + lastError) : ('Needs attention ' + errorCount + ' · ' + doneCount + '/' + Math.max(1, totalCount) + ' Done');
    } else if (totals && totalCount > 0) {
      metaText = 'Done · ' + totalCount + ' tasks · ' + fmtSwarmDuration(totals.totalDurationMs) + ' · ' + fmtSwarmCost(totals.costJpy);
    } else if (totalCount > 0) {
      metaText = 'Queue ' + totalCount + (queueEnabled === false ? ' (Auto-run off)' : '');
    } else {
      metaText = 'Run status';
    }

    if (waits.length) {
      metaText += (metaText ? ' · ' : '') + queueWaitSummary(waits);
      if (queueEnabled === false) metaText += ' (Auto-run off)';
    }
    const tooltip = [metaText, ...waits.map(w => w.slug + ' — ' + w.detail)].join('\\n');
    const dotHtml = isRunning
      ? '<span class="swarm-summary-spinner" aria-hidden="true"></span>'
      : '<span class="orch-dot ' + cardStateCls + '" aria-hidden="true"></span>';

    const quickBtns = [];
    if (firstApprovalSlug) {
      quickBtns.push('<button type="button" class="orch-action-btn is-approve" data-orch-action="approve" data-orch-slug="' + esc(firstApprovalSlug) + '">Approve</button>');
    } else if (firstRetrySlug && !isRunning) {
      quickBtns.push('<button type="button" class="orch-action-btn" data-orch-action="retry" data-orch-slug="' + esc(firstRetrySlug) + '">Retry</button>');
    }

    const pillsHtml = actionablePills.length > 0
      ? '<div class="swarm-summary-pills">' + actionablePills.slice(0, 4).map((p) =>
          '<span class="swarm-summary-pill ' + p.cls + '"><span class="orch-dot ' + p.cls + '" aria-hidden="true"></span><span>' + esc(p.slug) + ' (' + esc(p.label) + ')</span></span>'
        ).join('') + (actionablePills.length > 4 ? '<span class="swarm-summary-pill">+' + (actionablePills.length - 4) + '</span>' : '') + '</div>'
      : '';

    return {
      cardStateCls,
      dotCls: cardStateCls,
      html: '<div class="swarm-summary-row">' +
        '<div class="swarm-summary-lead">' + dotHtml + '<span class="swarm-summary-title">Execution flow</span><span class="swarm-summary-meta" title="' + esc(tooltip) + '">' + esc(metaText) + '</span></div>' +
        '<div class="swarm-summary-actions">' + quickBtns.join('') + '</div>' +
      '</div>' + pillsHtml,
    };
  }

  function syncSwarmPanelMount(){
    const panel = $('swarmPanel');
    const tl = $('timeline');
    if (!panel) return;
    if (panel.hidden || !tl) {
      setSwarmPanelMode(panel, false);
      parkSwarmPanel();
      return;
    }
    if (primarySwarmTargetMsgId) {
      setSwarmPanelMode(panel, true);
      const targetEl = primarySwarmTargetMsgId === '__pending__'
        ? streamEl
        : findMessageContainerById(primarySwarmTargetMsgId);
      if (targetEl) {
        mountPanelBeforeMsgBody(panel, targetEl);
      } else {
        const first = tl.firstChild || (Array.isArray(tl.children) ? tl.children[0] : null) || null;
        if (panel.parentNode !== tl || (first && first !== panel)) {
          if (panel.parentNode && typeof panel.parentNode.removeChild === 'function') {
            panel.parentNode.removeChild(panel);
          }
          if (first && first !== panel && typeof tl.insertBefore === 'function') {
            tl.insertBefore(panel, first);
          } else if (typeof tl.appendChild === 'function') {
            const already = Array.isArray(tl.children) && tl.children.indexOf(panel) !== -1;
            if (!already) tl.appendChild(panel);
          }
        }
      }
      return;
    }
    setSwarmPanelMode(panel, false);
    const first = tl.firstChild || (Array.isArray(tl.children) ? tl.children[0] : null) || null;
    if (panel.parentNode === tl && (!first || first === panel)) return;
    if (panel.parentNode && typeof panel.parentNode.removeChild === 'function') {
      panel.parentNode.removeChild(panel);
    }
    if (first && first !== panel && typeof tl.insertBefore === 'function') {
      tl.insertBefore(panel, first);
    } else if (typeof tl.appendChild === 'function') {
      const already = Array.isArray(tl.children) && tl.children.indexOf(panel) !== -1;
      if (!already) tl.appendChild(panel);
    }
  }

  function renderTimeline(sameSession, preCapturedPin){
    const tl = $('timeline');
    const wasPinned = preCapturedPin !== undefined ? preCapturedPin : syncTimelinePinBeforeMutation();
    const prevTop = tl.scrollTop;
    const follow = !sameSession || forceFollowBottom || wasPinned;
    const msgs = state.messages || [];
    const timelinePart = partitionTimelineMessages(msgs);
    const entries = timelinePart.entries;
    const isPendingInlineThread = Boolean(state.running && timelinePart.pendingThread);
    const tlFocusKey = sameSession && SUPPORTS_DOM_PATCH ? captureTreeFocus(tl) : null;

    if (!sameSession) {
      hideFloatingCommentTriggers();
      closeInlineCommentEditor();
    }

    if (!SUPPORTS_DOM_PATCH) {
      parkSwarmPanel();
      parkMonitor();
      parkInlineCommentEditor();
      streamEl = null;
      streamBodyEl = null;
      streamStatusEl = null;
      streamBadgeEl = null;
      renderedStreamBlocks = [];
      renderedMessageNodes = [];
      renderedMessageSigs = [];
      renderedEntries = [];
      tl.innerHTML = entries.map((entry) => {
        const m = entry.msg;
        const cls = m.role === 'system' ? 'system' : (m.role === 'user' ? 'user' : 'assistant');
        const idAttrs = m.role !== 'system' ? ' data-msg-id="'+esc(m.id || ('idx-' + entry.idx))+'" data-msg-idx="'+esc(String(entry.idx))+'"' : '';
        return '<div class="msg '+cls+'"'+idAttrs+'>'+buildMessageInnerHtml(m, entry.idx, entry.continuations)+'</div>';
      }).join('');
      if (state.running) {
        tl.appendChild(createPendingStreamNode());
        mountMonitorInStream();
      } else {
        pendingStreamBlocks = [];
        pendingStreamHtml = '';
        pendingStreamSessionId = null;
      }
    } else {
      if (!sameSession) {
        parkSwarmPanel();
        parkMonitor();
        parkInlineCommentEditor();
        while (tl.firstChild) tl.removeChild(tl.firstChild);
        renderedMessageNodes = [];
        renderedMessageSigs = [];
        renderedEntries = [];
        streamEl = null;
        streamBodyEl = null;
        streamStatusEl = null;
        streamBadgeEl = null;
        renderedStreamBlocks = [];
      }
      const nextSigs = entries.map((entry) => entrySig(entry));
      let k = 0;
      const common = Math.min(renderedMessageSigs.length, nextSigs.length);
      while (k < common && renderedMessageSigs[k] === nextSigs[k]) k += 1;

      const ed = $('inlineCommentEditor');
      const edInsideRemoved = Boolean(
        ed && ed.parentNode && ed.parentNode !== $('inlineCommentHost') &&
        renderedMessageNodes.slice(k).some((oldNode) => oldNode && isElementInside(oldNode, ed))
      );
      if (edInsideRemoved) parkInlineCommentEditor();
      if (streamEl && streamEl.parentNode && streamEl.parentNode !== tl) {
        streamEl.parentNode.removeChild(streamEl);
      }

      const swPanel = $('swarmPanel');
      const swInsideRemoved = Boolean(
        swPanel && swPanel.parentNode && swPanel.parentNode !== $('swarmHost') &&
        renderedMessageNodes.slice(k).some((oldNode) => oldNode && isElementInside(oldNode, swPanel))
      );
      if (swInsideRemoved) parkSwarmPanel();
      if (!state.running && streamEl && swPanel && isElementInside(streamEl, swPanel)) {
        parkSwarmPanel();
      }

      for (let r = k; r < renderedMessageNodes.length; r += 1) {
        const oldNode = renderedMessageNodes[r];
        if (oldNode && oldNode.parentNode === tl) tl.removeChild(oldNode);
      }
      renderedMessageNodes.length = k;
      renderedMessageSigs.length = k;
      renderedEntries.length = k;

      const canPromote = Boolean(
        sameSession &&
        !state.running &&
        streamEl &&
        streamBodyEl &&
        streamEl.parentNode === tl &&
        k === entries.length - 1 &&
        entries[k] &&
        entries[k].msg.role === 'assistant' &&
        entries[k].continuations.length === 0
      );
      if (!state.running) {
        parkMonitor();
      }
      if (!state.running && !canPromote && streamEl) {
        if (streamEl.parentNode === tl) tl.removeChild(streamEl);
        streamEl = null;
        streamBodyEl = null;
        streamStatusEl = null;
        streamBadgeEl = null;
        renderedStreamBlocks = [];
      }

      const streamAnchor = streamEl && streamEl.parentNode === tl ? streamEl : null;
      for (let eIdx = k; eIdx < entries.length; eIdx += 1) {
        const entry = entries[eIdx];
        const m = entry.msg;
        const idx = entry.idx;
        if (canPromote && eIdx === entries.length - 1) {
          parkMonitor();
          streamEl.className = 'msg assistant';
          if (streamEl.removeAttribute) {
            streamEl.removeAttribute('data-pending');
            streamEl.removeAttribute('aria-busy');
          }
          const msgId = m.id || ('idx-' + idx);
          if (streamEl.setAttribute) {
            streamEl.setAttribute('data-msg-id', msgId);
            streamEl.setAttribute('data-msg-idx', String(idx));
          }
          const metaEl = streamEl.firstElementChild;
          if (metaEl) metaEl.innerHTML = renderAssistantMetaInnerHtml(m.providerBadge, m.durationSec, msgId, idx, m.createdAt);
          const finalBlocks = Array.isArray(m.blocks) ? m.blocks : parseHtmlToBlocks(m.html || '<p>'+esc(m.markdown)+'</p>');
          patchStreamBody(streamBodyEl, finalBlocks);
          while (streamEl.children.length > 2) streamEl.removeChild(streamEl.lastElementChild);
          if (Array.isArray(m.attachments) && m.attachments.length) {
            const attsNode = parseSingleBlock('<div class="msg-atts">'+m.attachments.map((a) => renderSentAttachmentHtml(a)).join('')+'</div>');
            if (attsNode) streamEl.appendChild(attsNode);
          }
          const inspectionsHtml = renderInspectionsHtml(m);
          if (inspectionsHtml) {
            const inspectionsNode = parseSingleBlock(inspectionsHtml);
            if (inspectionsNode) streamEl.appendChild(inspectionsNode);
          }
          const suggestedHtml = renderSuggestedActionsHtml(m);
          if (suggestedHtml) {
            const suggestedNode = parseSingleBlock(suggestedHtml);
            if (suggestedNode) streamEl.appendChild(suggestedNode);
          }
          const taskGuardHtml = renderTaskGuardActionsHtml(m);
          if (taskGuardHtml) {
            const guardNode = parseSingleBlock(taskGuardHtml);
            if (guardNode) streamEl.appendChild(guardNode);
          }
          if (m.error) {
            const errNode = parseSingleBlock('<div class="errbox">'+esc(m.error)+'</div>');
            if (errNode) streamEl.appendChild(errNode);
          }
          const stepsHtml = renderStepsHtml(msgId, m.activities, m.durationSec);
          if (stepsHtml) {
            const stepsNode = parseSingleBlock(stepsHtml);
            if (stepsNode) streamEl.appendChild(stepsNode);
          }
          renderedMessageNodes.push(streamEl);
          renderedMessageSigs.push(nextSigs[eIdx]);
          renderedEntries.push(entry);
          streamEl = null;
          streamBodyEl = null;
          streamStatusEl = null;
          streamBadgeEl = null;
          renderedStreamBlocks = [];
        } else {
          const msgNode = createMessageNode(m, idx, entry.continuations);
          tl.insertBefore(msgNode, streamAnchor);
          renderedMessageNodes.push(msgNode);
          renderedMessageSigs.push(nextSigs[eIdx]);
          renderedEntries.push(entry);
        }
      }

      if (state.running) {
        if (!streamEl || (!isPendingInlineThread && streamEl.parentNode !== tl)) {
          const pNode = createPendingStreamNode();
          if (!isPendingInlineThread) tl.appendChild(pNode);
        } else {
          const badgeKey = state.runningBadge || 'antigravity';
          if (streamBadgeEl) {
            streamBadgeEl.className = 'badge badge-' + badgeKey;
            streamBadgeEl.textContent = BADGE_MAP[badgeKey] || 'Antigravity';
          }
          const hasContent = hasPendingStreamContent();
          syncStreamAwaitingBody(hasContent);
          syncPendingPill(hasContent);
          patchStreamBody(streamBodyEl, pendingStreamBlocks);
        }
        mountMonitorInStream();
      } else {
        pendingStreamBlocks = [];
        pendingStreamHtml = '';
        pendingStreamSessionId = null;
      }
    }

    if (!sameSession) {
      lastInlineThreadStateSig = '';
    }
    if (tlFocusKey) restoreTreeFocus(tl, tlFocusKey);
    syncSuggestedActionButtonsDisabled();
    syncSwarmPanelMount();
    renderInlineCommentCards();
    if (follow) {
      pinTimelineToBottom();
      schedulePostLayoutPin();
    } else {
      tl.scrollTop = prevTop;
      lastKnownScrollTop = tl.scrollTop;
      timelinePinned = false;
    }
    forceFollowBottom = false;
  }

  function syncSuggestedActionButtonsDisabled(){
    const tl = $('timeline');
    if (!tl || typeof tl.querySelectorAll !== 'function') return;
    const isDisabled = Boolean(state.running);
    for (const btn of tl.querySelectorAll('button.suggested-cmd-btn')) {
      btn.disabled = isDisabled;
    }
    for (const btn of tl.querySelectorAll('button.task-guard-btn')) {
      const action = btn.getAttribute ? btn.getAttribute('data-guard-action') : '';
      if (action === 'adopt') {
        const ownerRunning = btn.getAttribute ? btn.getAttribute('data-owner-running') === 'true' : false;
        btn.disabled = isDisabled || ownerRunning;
      }
    }
  }

  function updateMeter(){
    const m = $('ctxMeter'), tok = state.contextTokens || 0, cap = state.autoRotateTokens || 0;
    if (cap > 0) {
      if (tok >= cap) {
        m.textContent = 'Context '+fmtTok(tok)+' tok · Handoff next turn (threshold '+fmtTok(cap)+')';
        m.className = 'meter handoff';
      } else {
        m.textContent = 'Context '+fmtTok(tok)+' tok · Handoff at '+fmtTok(cap);
        m.className = tok >= cap * 0.75 ? 'meter warn' : 'meter';
      }
    } else {
      m.textContent = 'Context '+fmtTok(tok)+' tok · Automatic handoff disabled';
      m.className = 'meter';
    }
  }

  function isElementInside(container, target){
    if (!container || !target) return false;
    if (container === target) return true;
    return typeof container.contains === 'function' && Boolean(container.contains(target));
  }

  function flattenModelOptions(presets){
    const out = [];
    const seen = new Set();
    for (const p of (Array.isArray(presets) ? presets : [])) {
      if (!p || !p.id) continue;
      const items = Array.isArray(p.variants) && p.variants.length > 0
        ? p.variants.map((v) => ({ id: v.id, label: v.label || v.id, hint: p.hint || v.label || v.id }))
        : [{ id: p.id, label: p.label || p.id, hint: p.hint || p.id }];
      for (const item of items) {
        if (!item.id || seen.has(item.id)) continue;
        seen.add(item.id);
        out.push(item);
      }
    }
    return out;
  }

  function getModelOptionLabel(modelId){
    const presets = Array.isArray(state.modelPresets) ? state.modelPresets : [];
    const autoLabel = state.autoDefaultModelLabel || state.resolvedModelLabel || state.resolvedModel || '';
    const hit = presets.find((p) => p && p.id === modelId);
    if (hit) return hit.id === 'auto' && autoLabel ? ('Auto (' + autoLabel + ')') : (hit.label || hit.id);
    if (modelId === 'auto') return autoLabel ? ('Auto (' + autoLabel + ')') : 'Auto (use settings)';
    const flatHit = flattenModelOptions(presets).find((o) => o.id === modelId);
    if (flatHit) return flatHit.label;
    return (modelId === state.sessionModel && state.resolvedModelLabel) ? state.resolvedModelLabel : modelId;
  }

  function setModelPopoverOpen(open, restoreFocus){
    const pop = $('modelPopover');
    const btn = $('modelPickerBtn');
    const canOpen = Boolean(open) && !state.running && Boolean(state.activeId);
    modelPopoverOpen = canOpen;
    if (pop) pop.hidden = !canOpen;
    if (btn && btn.setAttribute) btn.setAttribute('aria-expanded', canOpen ? 'true' : 'false');
    if (!canOpen && restoreFocus && btn && typeof btn.focus === 'function') {
      focusNoScroll(btn);
    }
  }

  function closeModelPopover(restoreFocus){
    setModelPopoverOpen(false, restoreFocus);
  }

  function renderModelSelect(){
    const sel = $('modelSelect');
    const pickerBtn = $('modelPickerBtn');
    const pickerLabel = $('modelPickerLabel');
    const pop = $('modelPopover');
    const popList = $('modelPopoverList');
    const usageBtn = $('viewUsageBtn');
    const presets = Array.isArray(state.modelPresets) ? state.modelPresets : [];
    const sessionModel = state.sessionModel || 'auto';
    const autoLabel = state.autoDefaultModelLabel || state.resolvedModelLabel || state.resolvedModel || '';
    const isDisabled = Boolean(state.running || !state.activeId);
    const activeElBefore = isDisabled && typeof document !== 'undefined' ? document.activeElement : null;
    const focusOnDisabledControl = Boolean(
      activeElBefore && (
        activeElBefore === sel ||
        activeElBefore === pickerBtn ||
        isElementInside(pop, activeElBefore) ||
        (typeof activeElBefore.closest === 'function' && activeElBefore.closest('.model-popover'))
      )
    );
    const curLabel = state.resolvedModelLabel || state.resolvedModel || sessionModel;
    const titleText = 'PdM model: ' + curLabel + (sessionModel === 'auto' ? ' (Auto)' : ' (Pinned to session)');
    const flatOpts = flattenModelOptions(presets);
    const knownIds = new Set(flatOpts.map((o) => o.id));
    for (const p of presets) { if (p && p.id) knownIds.add(p.id); }

    if (sel) {
      const opts = flatOpts.map((o) => {
        const label = o.id === 'auto' && autoLabel ? ('Auto (' + autoLabel + ')') : (o.label || o.id);
        return '<option value="'+esc(o.id)+'" title="'+esc(o.hint || o.id)+'">'+esc(label)+'</option>';
      });
      if (sessionModel !== 'auto' && !knownIds.has(sessionModel)) {
        opts.push('<option value="'+esc(sessionModel)+'">'+esc(sessionModel)+'</option>');
      }
      sel.innerHTML = opts.join('');
      sel.value = sessionModel;
      sel.disabled = isDisabled;
      if (sel.setAttribute) sel.setAttribute('title', titleText);
    }

    if (pickerLabel) pickerLabel.textContent = getModelOptionLabel(sessionModel);
    if (pickerBtn) {
      pickerBtn.disabled = isDisabled;
      if (pickerBtn.setAttribute) pickerBtn.setAttribute('title', titleText);
    }
    if (usageBtn) usageBtn.disabled = isDisabled;

    if (popList) {
      const popRows = presets.map((p) => {
        const variants = Array.isArray(p.variants) ? p.variants : [];
        const hasEfforts = variants.length > 1;
        const rowSel = p.id === sessionModel || variants.some((v) => v.id === sessionModel);
        const label = p.id === 'auto' && autoLabel
          ? ('Auto (' + autoLabel + ')')
          : (hasEfforts ? (p.familyLabel || p.label || p.id) : (p.label || p.id));
        const badgeCls = p.badgeTone === 'notice' ? 'model-opt-badge is-notice' : 'model-opt-badge';
        const badgeHtml = p.badge ? '<span class="'+badgeCls+'">'+esc(p.badge)+'</span>' : '';
        const primaryBtn = '<button type="button" class="model-opt" role="option" data-model-id="'+esc(p.id)+'" aria-selected="'+(p.id === sessionModel ? 'true' : 'false')+'" title="'+esc(p.hint || p.id)+'">' +
          '<span class="model-opt-main"><span class="model-opt-label">'+esc(label)+'</span>'+badgeHtml+'</span>' +
          '<span class="model-opt-dot" aria-hidden="true"></span>' +
        '</button>';
        const effortsHtml = hasEfforts
          ? '<div class="model-efforts" role="group" aria-label="'+esc((p.familyLabel || p.label || p.id) + ' reasoning effort')+'">' +
              variants.map((v) => {
                const vSel = v.id === sessionModel;
                return '<button type="button" class="model-effort-btn'+(vSel ? ' is-selected' : '')+'" role="option" data-model-id="'+esc(v.id)+'" data-effort="'+esc(v.effort)+'" aria-selected="'+(vSel ? 'true' : 'false')+'" aria-pressed="'+(vSel ? 'true' : 'false')+'" title="'+esc(v.label || v.id)+'">'+esc(v.effortLabel)+'</button>';
              }).join('') +
            '</div>'
          : '';
        return '<div class="model-row'+(rowSel ? ' is-selected' : '')+'">'+primaryBtn+effortsHtml+'</div>';
      });
      if (sessionModel !== 'auto' && !knownIds.has(sessionModel)) {
        popRows.push(
          '<div class="model-row is-selected">' +
            '<button type="button" class="model-opt" role="option" data-model-id="'+esc(sessionModel)+'" aria-selected="true" title="'+esc(sessionModel)+'">' +
              '<span class="model-opt-main"><span class="model-opt-label">'+esc(sessionModel)+'</span></span>' +
              '<span class="model-opt-dot" aria-hidden="true"></span>' +
            '</button>' +
          '</div>'
        );
      }
      popList.innerHTML = popRows.join('');
    }

    if (isDisabled) {
      closeModelPopover(false);
      if (focusOnDisabledControl) {
        const fallback = $('sidebarToggleBtn');
        if (fallback && typeof fallback.focus === 'function') fallback.focus();
      }
    }
  }

  function updateMonitorTimers(preCapturedPin){
    const box = $('monitor');
    const wasPinned = preCapturedPin !== undefined ? preCapturedPin : syncTimelinePinBeforeMutation();
    const prevActive = box.classList.contains('active');
    const prevHeartHidden = $('monHeart').hidden;
    if (!state.running) {
      box.className = '';
      clearInterval(monTimer);
      monTimer = 0;
      monHeartbeat = null;
      monHeartbeatLink = null;
      monQuiet = false;
      $('monHeart').hidden = true;
      $('monHeart').className = 'mon-heart';
      $('monHeartText').textContent = '';
      $('monHeartLink').hidden = true;
      $('sendBtn').style.display = '';
      $('stopBtn').hidden = true;
      announceMonitorState('');
      if (wasPinned && preCapturedPin === undefined && prevActive) {
        pinTimelineToBottom();
        schedulePostLayoutPin();
      }
      return;
    }
    const nowMs = Date.now();
    const startMs = runStart || nowMs;
    const elapsed = Math.max(0, Math.floor((nowMs - startMs) / 1000));
    const hbAt = monHeartbeat && typeof monHeartbeat.updatedAtMs === 'number' && monHeartbeat.updatedAtMs > 0 ? monHeartbeat.updatedAtMs : 0;
    const lastObservedAt = Math.max(lastEventAt || 0, hbAt) || startMs;
    const quietSec = Math.max(0, Math.floor((nowMs - lastObservedAt) / 1000));
    $('monTimer').textContent = 'Elapsed ' + fmtTime(elapsed);
    $('monQuiet').textContent = 'Last update ' + fmtAge(quietSec);

    const heartEl = $('monHeart');
    const heartTextEl = $('monHeartText');
    const heartLinkEl = $('monHeartLink');
    let isQuiet = false;
    if (monHeartbeat && monHeartbeat.text) {
      const hbAge = Math.max(0, Math.floor((nowMs - (hbAt || lastEventAt || startMs)) / 1000));
      heartEl.hidden = false;
      if (hbAge < QUIET_SILENCE_THRESHOLD_SEC) {
        heartEl.className = 'mon-heart observed';
        heartTextEl.textContent = monHeartbeat.text + ' · ' + fmtAge(hbAge);
      } else {
        isQuiet = true;
        heartEl.className = 'mon-heart quiet';
        heartTextEl.textContent = monHeartbeat.text + ' · No response (last update ' + fmtAge(hbAge) + ' · status unknown)';
      }
      if (monHeartbeatLink) {
        heartLinkEl.hidden = false;
        heartLinkEl.setAttribute && heartLinkEl.setAttribute('data-file', monHeartbeatLink);
      } else {
        heartLinkEl.hidden = true;
      }
    } else {
      const silence = Math.max(0, Math.floor((nowMs - (lastEventAt || startMs)) / 1000));
      heartLinkEl.hidden = true;
      isQuiet = silence >= QUIET_SILENCE_THRESHOLD_SEC;
      heartEl.hidden = true;
      heartEl.className = 'mon-heart';
      heartTextEl.textContent = '';
    }
    monQuiet = isQuiet;
    $('monDot').className = isQuiet ? 'mon-dot quiet' : 'mon-dot';
    box.className = isQuiet ? 'active quiet' : 'active';
    const hasContent = hasPendingStreamContent();
    syncPendingPill(hasContent, isQuiet);
    const opText = monLabel || 'Waiting to start...';
    let semanticText = opText;
    if (monHeartbeat && monHeartbeat.text) {
      semanticText = opText + ' / ' + monHeartbeat.text + (isQuiet ? ' (no response · status unknown)' : '');
    } else if (isQuiet) {
      semanticText = opText + ' (no response · external status unknown)';
    }
    announceMonitorState(semanticText);
    const nextActive = true;
    const nextHeartHidden = heartEl.hidden;
    if (wasPinned && preCapturedPin === undefined && (prevActive !== nextActive || prevHeartHidden !== nextHeartHidden)) {
      pinTimelineToBottom();
      schedulePostLayoutPin();
    }
  }

  function renderMonitorActivities(){
    const summaryRow = $('monSummaryRow');
    const historyWrap = $('monHistoryWrap');
    const toggleBtn = $('monToggle');
    const latestEl = $('monLatest');
    const stepsEl = $('monSteps');
    if (!monActivities.length) {
      summaryRow.hidden = true;
      historyWrap.hidden = true;
      lastActsSig = '';
      stepsEl.innerHTML = '';
      return;
    }
    summaryRow.hidden = false;
    historyWrap.hidden = !monExpanded;
    if (toggleBtn.setAttribute) toggleBtn.setAttribute('aria-expanded', monExpanded ? 'true' : 'false');
    toggleBtn.textContent = 'History ' + monActivities.length + ' ' + (monExpanded ? '▾' : '▸');

    let latest = monActivities[monActivities.length - 1], runningCount = 0;
    for (let i = monActivities.length - 1; i >= 0; i -= 1) {
      if (monActivities[i].state === 'running') {
        if (runningCount === 0) latest = monActivities[i];
        runningCount += 1;
      }
    }
    const prefix = latest.state === 'running' ? 'Running: ' : 'Latest: ';
    const extraRun = latest.state === 'running' && runningCount > 1 ? ' (Also running ' + (runningCount - 1) + ')' : '';
    latestEl.textContent = prefix + latest.label + (latest.detail ? ' (' + latest.detail + ')' : '') + extraRun;

    const sig = JSON.stringify({ sid: state.activeId || '', acts: monActivities, links: monLogLinks });
    if (sig !== lastActsSig) {
      lastActsSig = sig;
      const prevTop = stepsEl.scrollTop;
      const followSteps = isNearBottom(stepsEl, 24);
      const focusKey = captureTreeFocus(stepsEl);
      stepsEl.innerHTML = renderActivityTreeHtml(monActivities, monLogLinks, 'live', state.activeId);
      if (followSteps) stepsEl.scrollTop = stepsEl.scrollHeight;
      else stepsEl.scrollTop = prevTop;
      if (focusKey) restoreTreeFocus(stepsEl, focusKey);
    }
  }

  function renderMonitor(preCapturedPin){
    const wasPinned = preCapturedPin !== undefined ? preCapturedPin : syncTimelinePinBeforeMutation();
    if (!state.running) {
      parkMonitor();
      lastActsSig = '';
      $('monSummaryRow').hidden = true;
      $('monHistoryWrap').hidden = true;
      $('monSteps').innerHTML = '';
      updateMonitorTimers(wasPinned);
      if (wasPinned && preCapturedPin === undefined) {
        pinTimelineToBottom();
        schedulePostLayoutPin();
      }
      return;
    }
    mountMonitorInStream();
    $('sendBtn').style.display = 'none';
    $('stopBtn').hidden = false;
    $('monBadge').textContent = monLabel || 'Waiting to start...';
    const hasContent = hasPendingStreamContent();
    syncStreamAwaitingBody(hasContent);
    syncPendingPill(hasContent);
    renderMonitorActivities();
    updateMonitorTimers(wasPinned);
    if (wasPinned && preCapturedPin === undefined) {
      pinTimelineToBottom();
      schedulePostLayoutPin();
    }
  }

  function ensureMonTimer(){ if (!monTimer) monTimer = setInterval(() => updateMonitorTimers(), 1000); }

  function readFileAsInline(file, fallbackName){
    if (!file) return;
    if (file.size > 8 * 1024 * 1024) { vscode.postMessage({ type: 'notifyWarn', message: 'Attachments must be 8 MB or smaller. For larger videos, use 📎 or drag from Explorer: ' + (file.name || fallbackName) }); return; }
    const targetSessionId = state.activeId || '';
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        vscode.postMessage({ type: 'attachInlineFile', name: file.name || fallbackName, mimeType: file.type || '', dataUrl: reader.result, ...(targetSessionId ? { sessionId: targetSessionId } : {}) });
      }
    };
    reader.readAsDataURL(file);
  }

  function disarmDelete(rerender){
    const had = armedDeleteSessionId !== null;
    armedDeleteSessionId = null;
    clearTimeout(armedDeleteTimer);
    armedDeleteTimer = 0;
    if (had && rerender) renderSessionNavigator();
  }
  function armDelete(sid){
    if (!sid) return;
    armedDeleteSessionId = sid;
    clearTimeout(armedDeleteTimer);
    armedDeleteTimer = setTimeout(() => { disarmDelete(true); }, 4000);
    renderSessionNavigator();
  }
  function updateSidebarToggleAria(){
    const btn = $('sidebarToggleBtn');
    if (!btn) return;
    if (btn.setAttribute) btn.setAttribute('aria-expanded', sidebarOpen ? 'true' : 'false');
    const baseLabel = sidebarOpen ? 'Close history sidebar' : 'Open history sidebar';
    const fullLabel = lastToggleLabelParts.length ? (baseLabel + ' (' + lastToggleLabelParts.join(' · ') + ')') : baseLabel;
    if (btn.setAttribute) {
      btn.setAttribute('aria-label', fullLabel);
      btn.setAttribute('title', fullLabel);
    }
  }
  function syncSidebarLayout(restoreFocus, focusSearchOnOpen){
    const wasOpen = sidebarOpen;
    sidebarOpen = wideMode ? wideSidebarOpen : narrowDrawerOpen;
    const shell = $('appShell');
    const sidebar = $('chatSidebar');
    const backdrop = $('sidebarBackdrop');
    const closeBtn = $('sidebarCloseBtn');
    const toggleBtn = $('sidebarToggleBtn');
    if (shell && shell.classList) {
      if (wideMode) shell.classList.remove('is-narrow');
      else shell.classList.add('is-narrow');
      if (sidebarOpen) {
        shell.classList.add('is-sidebar-open');
        shell.classList.remove('is-sidebar-collapsed');
      } else {
        shell.classList.remove('is-sidebar-open');
        shell.classList.add('is-sidebar-collapsed');
      }
    }
    if (sidebar) sidebar.hidden = false;
    if (backdrop) backdrop.hidden = !(!wideMode && sidebarOpen);
    const topbarBrand = $('topbarBrand');
    if (topbarBrand) topbarBrand.hidden = sidebarOpen;
    if (toggleBtn) toggleBtn.hidden = sidebarOpen;
    if (closeBtn) closeBtn.hidden = !sidebarOpen;
    if (!wideMode || !sidebarOpen) finishSidebarResize(false);
    syncSidebarWidth();
    updateSidebarToggleAria();
    if (!sidebarOpen) {
      if (wasOpen) disarmDelete(true);
      else disarmDelete(false);
      const activeEl = document.activeElement;
      const focusInSidebar = Boolean(sidebar && activeEl && (activeEl === sidebar || (sidebar.contains && sidebar.contains(activeEl))));
      if (wasOpen && (restoreFocus || focusInSidebar)) {
        if (toggleBtn && toggleBtn.focus) toggleBtn.focus();
      }
    } else if (!wasOpen && focusSearchOnOpen) {
      const searchEl = $('sessionSearch');
      if (searchEl && searchEl.focus) searchEl.focus();
    }
    if (wasOpen !== sidebarOpen && sessionSearchQuery) renderSessionNavigator();
    renderOrchestratorQueue();
  }
  function syncSidebarWidth(){
    const bounds = getSidebarWidthBounds();
    const applied = clampSidebarWidth(preferredSidebarWidth, bounds);
    appliedSidebarWidth = applied;
    const sidebar = $('chatSidebar');
    const resizer = $('sidebarResizer');
    const showResizer = Boolean(wideMode && sidebarOpen);
    if (resizer) {
      resizer.hidden = !showResizer;
      if (typeof resizer.setAttribute === 'function') {
        resizer.setAttribute('aria-valuemin', String(bounds.min));
        resizer.setAttribute('aria-valuemax', String(bounds.max));
        resizer.setAttribute('aria-valuenow', String(applied));
      }
    }
    if (sidebar && sidebar.style) {
      if (showResizer) sidebar.style.width = applied + 'px';
      else sidebar.style.width = '';
    }
  }
  function setSidebarOpen(open, restoreFocus, focusSearchOnOpen){
    if (wideMode) wideSidebarOpen = Boolean(open);
    else narrowDrawerOpen = Boolean(open);
    syncSidebarLayout(restoreFocus, focusSearchOnOpen);
  }
  function syncSwarmTableOverflow(){
    const shell = $('swarmTableShell');
    const wrap = $('swarmTableWrap');
    const hint = $('swarmTableScrollHint');
    if (!wrap) return;
    const sw = wrap.scrollWidth || 0;
    const cw = wrap.clientWidth || 0;
    const sl = wrap.scrollLeft || 0;
    const hasOverflow = sw > cw + 2;
    const hasLeft = hasOverflow && sl > 2;
    const hasRight = hasOverflow && (sl + cw < sw - 2);
    if (shell && shell.classList) {
      if (typeof shell.classList.toggle === 'function') {
        shell.classList.toggle('has-overflow-left', hasLeft);
        shell.classList.toggle('has-overflow-right', hasRight);
      } else {
        if (hasLeft) shell.classList.add('has-overflow-left'); else shell.classList.remove('has-overflow-left');
        if (hasRight) shell.classList.add('has-overflow-right'); else shell.classList.remove('has-overflow-right');
      }
    }
    if (hint) hint.hidden = !hasOverflow;
  }

  function handleViewportResize(){
    const nextWide = isWideViewport();
    if (nextWide === wideMode) {
      syncSidebarWidth();
      syncSwarmTableOverflow();
      return;
    }
    wideMode = nextWide;
    if (!wideMode) narrowDrawerOpen = false;
    syncSidebarLayout(false, false);
    syncSwarmTableOverflow();
  }

  function normSearch(str){
    const s = String(str || '');
    const norm = typeof s.normalize === 'function' ? s.normalize('NFKC') : s;
    return norm.toLowerCase().replace(/\\s+/g, ' ').trim();
  }
  function parseTs(v){
    if (!v) return -Infinity;
    const t = Date.parse(v);
    return isFinite(t) ? t : -Infinity;
  }
  function getSortedSessions(list){
    return (list || []).map((s, idx) => ({ s, idx })).sort((a, b) => {
      const ta = parseTs(a.s.lastActivityAt || a.s.updatedAt || a.s.createdAt);
      const tb = parseTs(b.s.lastActivityAt || b.s.updatedAt || b.s.createdAt);
      if (ta !== tb) return tb > ta ? 1 : -1;
      const ca = parseTs(a.s.createdAt);
      const cb = parseTs(b.s.createdAt);
      if (ca !== cb) return cb > ca ? 1 : -1;
      return a.idx - b.idx;
    }).map((x) => x.s);
  }
  function fmtUpdatedAt(iso){
    if (!iso) return '';
    const ms = Date.parse(iso);
    if (!isFinite(ms)) return '';
    const diffSec = Math.floor((Date.now() - ms) / 1000);
    if (diffSec >= -60 && diffSec < 60) return 'Just now';
    if (diffSec >= 60 && diffSec < 3600) return Math.floor(diffSec / 60) + 'm ago';
    if (diffSec >= 3600 && diffSec < 86400) return Math.floor(diffSec / 3600) + 'h ago';
    if (diffSec >= 86400 && diffSec < 7 * 86400) return Math.floor(diffSec / 86400) + 'd ago';
    const d = new Date(ms);
    if (d && typeof d.getTime === 'function' && d.getTime() === ms) {
      return d.getFullYear() + '/' + String(d.getMonth() + 1).padStart(2, '0') + '/' + String(d.getDate()).padStart(2, '0');
    }
    const isoPrefix = String(iso).slice(0, 10);
    return /^\\d{4}-\\d{2}-\\d{2}$/.test(isoPrefix) ? isoPrefix.replace(/-/g, '/') : isoPrefix;
  }
  function focusNoScroll(el){
    if (!el || !el.focus) return;
    try { el.focus({ preventScroll: true }); } catch { el.focus(); }
  }
  function getSessionRows(){
    const list = $('sessionList');
    if (!list || !list.querySelectorAll || list.hidden) return [];
    return Array.from(list.querySelectorAll('button.session-row')).filter((r) => !r.hidden);
  }
  function buildOrchSessionStateMap(){
    const map = new Map();
    const queue = state && state.orchestratorQueue && typeof state.orchestratorQueue === 'object' ? state.orchestratorQueue : null;
    if (!queue) return map;
    const ensure = (sid) => {
      let rec = map.get(sid);
      if (!rec) { rec = { active: false, stages: new Set(), error: false, labels: new Set(), waits: [] }; map.set(sid, rec); }
      return rec;
    };
    const matchSessionId = (item, sessionIds) => {
      if (item && typeof item.sourceChatId === 'string' && sessionIds.has(item.sourceChatId)) return item.sourceChatId;
      const slug = item && typeof item.slug === 'string' ? item.slug : '';
      if (slug.startsWith('chat-')) {
        const candidate = slug.slice(5);
        if (sessionIds.has(candidate)) return candidate;
      }
      return '';
    };
    const sessionIds = new Set(Array.isArray(state.sessions) ? state.sessions.map((s) => s && s.id).filter(Boolean) : []);
    const itemIdToChatId = new Map();
    const slugToChatId = new Map();
    const items = Array.isArray(queue.items) ? queue.items : [];
    for (let i = 0; i < items.length; i += 1) {
      const it = items[i];
      const sid = matchSessionId(it, sessionIds);
      if (!sid) continue;
      if (it && it.id) itemIdToChatId.set(String(it.id), sid);
      if (it && it.slug) slugToChatId.set(String(it.slug), sid);
      const meta = getOrchStageMeta(it && it.stage);
      const rec = ensure(sid);
      if (isOrchExecuting(it, queue)) {
        rec.active = true;
        rec.labels.add(meta.group === 'active' ? meta.label : 'Running');
      } else if (meta.group === 'waiting' || meta.group === 'queued') {
        rec.stages.add(it.stage);
        if (meta.group === 'queued') {
          const wait = queueWait(it, queue);
          rec.waits.push(wait);
          rec.labels.add(it.slug + ' — ' + wait.detail);
        } else rec.labels.add(meta.label);
        if (it.stage === 'AWAITING_DESIGN_APPROVAL' || it.stage === 'AWAITING_MERGE_APPROVAL') rec.approval = true;
      } else if (meta.group === 'error') { rec.error = true; rec.labels.add(meta.label); }
    }
    const activeSessions = Array.isArray(queue.activeSessions) ? queue.activeSessions : [];
    for (let i = 0; i < activeSessions.length; i += 1) {
      const as = activeSessions[i];
      if (!as || (as.status && as.status !== 'RUNNING')) continue;
      const slug = typeof as.slug === 'string' ? as.slug : '';
      let sid = (as.itemId && itemIdToChatId.get(String(as.itemId))) || (slug && slugToChatId.get(slug)) || '';
      if (!sid && slug.startsWith('chat-')) {
        const candidate = slug.slice(5);
        if (sessionIds.has(candidate)) sid = candidate;
      }
      if (!sid) continue;
      const rec = ensure(sid);
      rec.active = true;
      rec.labels.add(as.lane || 'running');
    }
    // The detail panel is scoped to the selected chat. Sidebar activity must cover every chat.
    const sidebar = queue.telemetry?.sidebar;
    for (const sid of sidebar?.running || []) if (sessionIds.has(sid)) ensure(sid).active = true;
    for (const sid of sidebar?.scopePending || []) if (sessionIds.has(sid)) ensure(sid).decision = true;
    const holders = !sidebar && queue.telemetry && Array.isArray(queue.telemetry.activeBallHolders) ? queue.telemetry.activeBallHolders : [];
    const telemetryChatId = queue.telemetry && typeof queue.telemetry.chatSessionId === 'string' && sessionIds.has(queue.telemetry.chatSessionId)
      ? queue.telemetry.chatSessionId
      : '';
    for (let i = 0; i < holders.length; i += 1) {
      const h = holders[i];
      const wid = h && typeof h.workOrderId === 'string' ? h.workOrderId : '';
      let sid = '';
      if (wid.startsWith('chat-')) {
        const candidate = wid.slice(5);
        if (sessionIds.has(candidate)) sid = candidate;
      }
      if (!sid && wid && slugToChatId.has(wid)) sid = slugToChatId.get(wid);
      if (!sid && telemetryChatId) sid = telemetryChatId;
      if (!sid) continue;
      const rec = ensure(sid);
      rec.active = true;
      rec.labels.add((h.actor || '') + ':' + (h.stage || ''));
    }
    for (const request of Array.isArray(queue.pendingHumanDecisions) ? queue.pendingHumanDecisions : []) {
      for (const sid of decisionChats(request, items)) {
        if (sessionIds.has(sid)) ensure(sid).decision = true;
      }
    }
    return map;
  }
  const railIcons = {
    decision: ['Decision pending', 'M10 2 18 10 10 18 2 10Z M10 6v5 M10 14v.1'],
    running: ['Running', 'M3 10a7 7 0 1 0 7-7 M8 7l5 3-5 3Z'],
    waiting: ['Waiting', 'M4 3h12 M4 17h12 M5 3v3l10 8v3 M15 3v3L5 14v3'],
    error: ['Error', 'M3 10a7 7 0 1 0 14 0 7 7 0 1 0-14 0 M7 7l6 6 M13 7l-6 6'],
    unread: ['Unread', 'M3 5h14v9H8l-5 3Z M7 9l2 2 4-4'],
    read: ['Chat', 'M3 4h14v10H8l-5 3Z'],
  };
  function sessionStatus(s, directRunning, info){
    if (info?.decision && (info.active || directRunning)) return { kind: 'running', label: 'Running · decision pending' };
    if (info?.active) return { kind: 'running', label: 'Running' };
    if (directRunning) return { kind: 'running', label: info?.stages.size || info?.decision ? 'Responding' : 'Running' };
    if (info?.decision) return { kind: 'waiting', label: 'Decision pending' };
    if (info?.approval) return { kind: 'waiting', label: 'Awaiting approval' };
    if (info?.error || (s.unread && s.lastRunStatus === 'error')) return { kind: 'error', label: 'Error' };
    if (info?.stages.size) {
      const waits = info.waits;
      const label = info.stages.has('INTEGRATION_HELD') ? 'Merge on hold'
        : info.stages.has('STAGED') ? 'Awaiting merge'
        : !waits.length ? 'Queued'
        : waits.length === 1 ? waits[0].badge
        : (waits.every(w => w.badge === waits[0].badge) ? waits[0].badge : 'Queued') + ' ' + waits.length;
      return { kind: 'waiting', label };
    }
    return s.unread ? { kind: 'unread', label: 'Unread' } : { kind: 'read', label: 'Chat' };
  }
  function renderSessionItemHtml(s, status, orchInfo){
    const { kind: statusKind, label: statusLabel } = status;
    const isCurrent = s.id === state.activeId;
    const isArmed = armedDeleteSessionId === s.id;
    const rowTitle = s.displayTitle || s.title || 'Consultation';
    const preview = s.preview || 'No messages yet';
    const isEmptyPreview = s.previewKind === 'empty' || preview === 'No messages yet';
    const timeIso = s.lastActivityAt || s.updatedAt || s.createdAt || '';
    const timeLabel = fmtUpdatedAt(timeIso) || 'Unknown time';
    const msgCount = typeof s.messageCount === 'number' ? s.messageCount : (typeof s.turnCount === 'number' ? s.turnCount : 0);
    const itemClasses = ['session-item'];
    if (isCurrent) itemClasses.push('is-current');
    if (statusKind === 'running') itemClasses.push('is-running');
    else if (statusKind === 'error') itemClasses.push('is-unread-error');
    else if (statusKind === 'unread') itemClasses.push('is-unread-done');
    if (isArmed) itemClasses.push('is-armed-delete');
    const statusBadgeHtml = statusKind === 'read' ? '' :
      '<span class="session-badge session-' + statusKind + '-badge">' + esc(statusLabel) + '</span>';
    const sidAttr = esc(s.id || '');
    const orchNote = orchInfo?.labels.size ? (' [' + [...orchInfo.labels].join(', ') + ']') : '';
    const previewSnippet = preview.length > 120 ? preview.slice(0, 120) + '…' : preview;
    const iconKind = orchInfo?.decision || orchInfo?.approval ? 'decision' : statusKind;
    const iconPath = railIcons[iconKind][1];
    const context = statusLabel + (orchInfo?.waits.length ? ' · ' + queueWaitSummary(orchInfo.waits) : '') + orchNote;
    const rowLabel = esc(rowTitle + ' · ' + context);
    const rowTooltip = esc(rowTitle + ' · ' + context + (previewSnippet ? ' — ' + previewSnippet : ''));
    const renameLabel = esc('Rename session: ' + rowTitle);
    const deleteTitle = isArmed ? 'Click again to delete' : 'Delete session';
    const deleteLabel = esc((isArmed ? 'Click again to delete: ' : 'Delete session: ') + rowTitle);
    return '<li class="' + itemClasses.join(' ') + '">' +
      '<button type="button" class="session-row' + (isCurrent ? ' is-current' : '') + '" data-session-id="' + sidAttr + '" title="' + rowTooltip + '" aria-label="' + rowLabel + '"' + (isCurrent ? ' aria-current="true"' : '') + '>' +
        '<svg class="rail-icon ' + iconKind + '" width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" stroke-linecap="round" aria-hidden="true"><path d="' + iconPath + '"/></svg>' +
        '<div class="session-row-top"><span class="session-row-title-wrap"><span class="session-status-dot is-' + statusKind + '" aria-hidden="true"></span><span class="session-row-title">' + esc(rowTitle) + '</span></span>' +
        (statusBadgeHtml ? '<span class="session-row-badges">' + statusBadgeHtml + '</span>' : '') + '</div>' +
        '<div class="session-row-preview sr-only' + (isEmptyPreview ? ' is-empty' : '') + '">' + esc(preview) + '</div>' +
        '<div class="session-row-meta"><span class="session-row-time" title="' + esc(timeIso) + '">' + esc(timeLabel) + '</span><span class="session-row-sep sr-only" aria-hidden="true">·</span><span class="session-row-count sr-only">' + esc(String(msgCount)) + '</span></div>' +
      '</button>' +
      '<div class="session-row-actions">' +
        '<button type="button" class="row-action-btn row-rename-btn" data-action="rename" data-session-id="' + sidAttr + '" title="Rename session" aria-label="' + renameLabel + '">✎</button>' +
        '<button type="button" class="row-action-btn row-delete-btn' + (isArmed ? ' is-armed' : '') + '" data-action="delete" data-session-id="' + sidAttr + '" title="' + deleteTitle + '" aria-label="' + deleteLabel + '">' + (isArmed ? '⚠ Delete?' : '🗑') + '</button>' +
      '</div>' +
    '</li>';
  }
  function renderSessionNavigator(){
    const runSet = new Set(state.runningIds || []);
    if (state.running && state.activeId) runSet.add(state.activeId);
    const orchMap = buildOrchSessionStateMap();
    const qTrim = String(sessionSearchQuery || '').trim();
    const qNorm = sidebarOpen ? normSearch(sessionSearchQuery) : '';
    const tokens = qNorm ? qNorm.split(' ') : [];
    const clearBtn = $('sessionSearchClear');
    if (clearBtn) clearBtn.hidden = !qTrim;

    const sorted = getSortedSessions(state.sessions || []);
    if (armedDeleteSessionId && !sorted.some((s) => s.id === armedDeleteSessionId)) {
      disarmDelete(false);
    }
    const totalCount = sorted.length;
    let runningCount = 0;
    let waitingCount = 0;
    const statuses = new Map();
    let unreadErrorCount = 0;
    let unreadDoneCount = 0;
    for (let i = 0; i < sorted.length; i += 1) {
      const s = sorted[i];
      const status = sessionStatus(s, runSet.has(s.id), orchMap.get(s.id));
      statuses.set(s.id, status);
      if (status.kind === 'running') runningCount += 1;
      else if (status.kind === 'waiting') waitingCount += 1;
      else if (status.kind === 'error') unreadErrorCount += 1;
      else if (status.kind === 'unread') unreadDoneCount += 1;
    }
    const activeSession = sorted.find((s) => s.id === state.activeId) || null;
    const activeSessionRunning = statuses.get(state.activeId)?.kind === 'running';
    const filtered = tokens.length === 0 ? sorted : sorted.filter((s) => {
      const hay = normSearch([s.title || '', s.displayTitle || '', s.preview || '', s.searchText || ''].join(' '));
      return tokens.every((tok) => hay.indexOf(tok) !== -1);
    });

    const headerTitle = activeSession
      ? (activeSession.displayTitle || activeSession.title || 'Consultation')
      : (totalCount === 0 ? 'Consultation' : 'Loading...');
    const titleEl = $('currentSessionTitle');
    if (titleEl) {
      titleEl.textContent = headerTitle;
      if (titleEl.setAttribute) titleEl.setAttribute('title', headerTitle);
    }
    const liveDot = $('currentSessionRunning');
    if (liveDot) {
      const nextHidden = !(state.running || activeSessionRunning);
      const wasHidden = liveDot.hidden;
      liveDot.hidden = nextHidden;
      if (wasHidden && !nextHidden) syncSpinnerPhase(liveDot);
    }
    const countBadge = $('sessionCountBadge');
    if (countBadge) countBadge.textContent = String(totalCount);

    const badgesEl = $('sidebarToggleBadges');
    const badgeHtmlParts = [];
    const ariaParts = [];
    if (runningCount > 0) {
      badgeHtmlParts.push('<span class="toggle-status-badge is-running">Run ' + runningCount + '</span>');
      ariaParts.push('Running ' + runningCount);
    }
    if (waitingCount > 0) {
      badgeHtmlParts.push('<span class="toggle-status-badge is-waiting">Queued ' + waitingCount + '</span>');
      ariaParts.push('Waiting ' + waitingCount);
    }
    if (unreadErrorCount > 0) {
      badgeHtmlParts.push('<span class="toggle-status-badge is-error">Error ' + unreadErrorCount + '</span>');
      ariaParts.push('Error ' + unreadErrorCount);
    }
    if (unreadDoneCount > 0) {
      badgeHtmlParts.push('<span class="toggle-status-badge is-unread">Unread ' + unreadDoneCount + '</span>');
      ariaParts.push('Unread ' + unreadDoneCount);
    }
    lastToggleLabelParts = ariaParts;
    if (badgesEl) {
      badgesEl.innerHTML = badgeHtmlParts.join('');
      badgesEl.hidden = badgeHtmlParts.length === 0;
    }
    updateSidebarToggleAria();

    const metaEl = $('sessionPanelMeta');
    if (metaEl) {
      if (qTrim) {
        metaEl.textContent = 'Showing ' + filtered.length + ' of ' + totalCount;
      } else {
        const metaParts = ['Total ' + totalCount];
        if (runningCount > 0) metaParts.push('Running ' + runningCount);
        if (waitingCount > 0) metaParts.push('Waiting ' + waitingCount);
        const unreadTotal = unreadErrorCount + unreadDoneCount;
        if (unreadTotal > 0) metaParts.push('Unread ' + unreadTotal + (unreadErrorCount > 0 ? ' (Error ' + unreadErrorCount + ')' : ''));
        metaEl.textContent = metaParts.join(' · ');
      }
    }

    const listEl = $('sessionList'), emptyEl = $('sessionEmpty'), emptyTextEl = $('sessionEmptyText'), emptyClearBtn = $('sessionEmptyClearBtn');
    const prevListScrollTop = listEl ? (listEl.scrollTop || 0) : 0;
    const activeEl = document.activeElement;
    const inList = Boolean(activeEl && activeEl.getAttribute && listEl && listEl.contains && listEl.contains(activeEl));
    const focusSid = inList ? activeEl.getAttribute('data-session-id') : null;
    const focusAction = inList ? activeEl.getAttribute('data-action') : null;

    if (filtered.length === 0) {
      if (listEl) { listEl.hidden = true; if (lastSessionListHtml !== '') { listEl.innerHTML = ''; lastSessionListHtml = ''; } listEl.scrollTop = 0; }
      if (emptyEl) emptyEl.hidden = false;
      if (emptyTextEl) emptyTextEl.textContent = qTrim ? ('No chats match “' + qTrim + '”') : 'No chat history yet';
      if (emptyClearBtn) emptyClearBtn.hidden = !qTrim;
      if ((focusSid || focusAction) && sidebarOpen) focusNoScroll($('sessionSearch'));
      return;
    }

    if (emptyEl) emptyEl.hidden = true;
    if (listEl) {
      listEl.hidden = false;
      const nextListHtml = filtered.map((s) => renderSessionItemHtml(s, statuses.get(s.id), orchMap.get(s.id))).join('');
      if (nextListHtml !== lastSessionListHtml) {
        listEl.innerHTML = nextListHtml;
        lastSessionListHtml = nextListHtml;
        listEl.scrollTop = prevListScrollTop;
        let match = null;
        if (focusSid) {
          if (focusAction && listEl.querySelectorAll) {
            const cls = focusAction === 'rename' ? 'button.row-rename-btn' : focusAction === 'delete' ? 'button.row-delete-btn' : '';
            const btns = cls ? Array.from(listEl.querySelectorAll(cls)) : [];
            match = btns.find((b) => b.getAttribute && b.getAttribute('data-session-id') === focusSid) || null;
          }
          if (!match) {
            match = getSessionRows().find((r) => r.getAttribute && r.getAttribute('data-session-id') === focusSid) || null;
          }
        }
        if (match) focusNoScroll(match);
        else if ((focusSid || focusAction) && sidebarOpen) focusNoScroll($('sessionSearch'));
        listEl.scrollTop = prevListScrollTop;
        syncSpinnerPhase(listEl);
      }
    }
  }

  const ORCH_STAGE_META = {
    DESIGNING: { label: 'Designing', cls: 'is-active', group: 'active' },
    IMPLEMENTING: { label: 'Implementing', cls: 'is-active', group: 'active' },
    POST_VERIFY: { label: 'Processing verification results', cls: 'is-active', group: 'active' },
    REVIEWING: { label: 'Reviewing', cls: 'is-active', group: 'active' },
    MERGING: { label: 'Merging', cls: 'is-active', group: 'active' },
    QUEUED_DESIGN: { label: 'Queued', cls: 'is-queued', group: 'queued' },
    QUEUED_IMPL: { label: 'Queued', cls: 'is-queued', group: 'queued' },
    QUEUED_MERGE: { label: 'Queued', cls: 'is-queued', group: 'queued' },
    DESIGN_QUEUED: { label: 'Queued', cls: 'is-queued', group: 'queued' },
    IMPL_QUEUED: { label: 'Queued', cls: 'is-queued', group: 'queued' },
    REVIEW_QUEUED: { label: 'Queued for review', cls: 'is-queued', group: 'queued' },
    MERGE_QUEUED: { label: 'Queued', cls: 'is-queued', group: 'queued' },
    AWAITING_DESIGN_APPROVAL: { label: 'Awaiting design approval', cls: 'is-waiting', group: 'waiting' },
    INTEGRATION_HELD: { label: 'Merge on hold · local changes', cls: 'is-waiting', group: 'waiting' },
    DEPENDENCY_WAIT: { label: 'Waiting for dependencies', cls: 'is-queued', group: 'queued' },
    AWAITING_HUMAN_APPROVAL: { label: 'Awaiting human decision', cls: 'is-waiting', group: 'waiting' },
    AWAITING_MERGE_APPROVAL: { label: 'Awaiting merge approval', cls: 'is-waiting', group: 'waiting' },
    STAGED: { label: 'Staged', cls: 'is-waiting', group: 'waiting' },
    VERIFY_FAILED: { label: 'Verification failed', cls: 'is-error', group: 'error' },
    BLOCKED: { label: 'Blocked', cls: 'is-error', group: 'error' },
    MERGED: { label: 'Done', cls: 'is-done', group: 'done' },
    CANCELLED: { label: 'Cancelled', cls: 'is-queued', group: 'cancelled' },
    DISCARDED: { label: 'Cancelled', cls: 'is-queued', group: 'cancelled' },
  };
  ${chatDecisionScopeScript}
  ${queueWaitScript}
  function getOrchStageMeta(stage){
    return ORCH_STAGE_META[stage] || { label: String(stage || 'Queued'), cls: 'is-queued', group: 'queued' };
  }
  function fmtSwarmDuration(ms){
    const safe = Math.max(0, Math.round(Number(ms) || 0));
    if (safe < 1000) return safe + 'ms';
    const sec = safe / 1000;
    if (sec < 60) return sec.toFixed(1) + 's';
    const totalSec = Math.round(sec);
    const mins = Math.floor(totalSec / 60);
    const rem = totalSec % 60;
    return mins + 'm ' + String(rem).padStart(2, '0') + 's';
  }
  function fmtSwarmTokens(count){
    const v = Math.max(0, Math.trunc(Number(count) || 0));
    if (v >= 1000000) return (v / 1000000).toFixed(2) + 'M';
    if (v >= 1000) return (v / 1000).toFixed(1) + 'k';
    return String(v);
  }
  function fmtSwarmCost(jpy){
    const v = Number(jpy);
    const safe = Number.isFinite(v) && v > 0 ? Math.round(v * 100) / 100 : 0;
    return '¥' + safe.toFixed(1);
  }
  function renderSwarmTelemetry(telemetry, hasVisible, queueItems, queue, lastError, queueEnabled, pendingHumanDecisions){
    const panel = $('swarmPanel');
    const topDot = $('openFlowPanelDot');
    if (!panel) return;
    const showPanel = Boolean(hasVisible);
    panel.hidden = !showPanel;
    if (!showPanel) {
      if (lastFlowBoardHtml !== '') { panel.innerHTML = ''; lastFlowBoardHtml = ''; }
      if (topDot) topDot.className = 'orch-dot is-queued';
      parkSwarmPanel();
      return;
    }
    const modeCls = primarySwarmTargetMsgId ? 'is-embedded' : 'is-standalone';
    const res = buildSwarmSummaryCardHtml({
      telemetry,
      items: queueItems,
      queue,
      lastError,
      queueEnabled,
      pendingHumanDecisions,
    });
    panel.className = 'swarm-summary-card ' + modeCls + ' ' + res.cardStateCls;
    if (topDot) topDot.className = 'orch-dot ' + res.dotCls;
    if (res.html !== lastFlowBoardHtml) {
      panel.innerHTML = res.html;
      lastFlowBoardHtml = res.html;
      syncSpinnerPhase(panel);
    }
    syncSwarmPanelMount();
  }
  function parseIsoMs(ts){
    if (!ts || typeof ts !== 'string') return NaN;
    const ms = Date.parse(ts);
    return Number.isFinite(ms) ? ms : NaN;
  }

  function renderDecisionBox(requests){
    const box = $('decisionBox');
    if (!box) return;
    const html = requests.map(r => {
      const options = Array.isArray(r.options) ? r.options.filter(o => typeof o === 'string' && o.trim()) : [];
      return '<article><strong>Decision pending · '+esc(r.workOrderId || 'Workspace')+'</strong>'
        + '<p>'+esc(r.summary || r.reason || 'Details unavailable. Open the response form to check the request.')+'</p>'
        + (r.reason && r.reason !== r.summary ? '<details><summary>Reason</summary><p>'+esc(r.reason)+'</p></details>' : '')
        + (options.length ? '<ol>'+options.map(o => '<li>'+esc(o)+'</li>').join('')+'</ol>' : '')
        + (r.id ? '<button type="button" class="btn" data-decision-id="'+esc(r.id)+'">Respond to request</button>' : '')
        + '</article>';
    }).join('');
    box.hidden = !html;
    if (box._decisionHtml !== html) {
      box.innerHTML = html;
      box._decisionHtml = html;
      box.scrollTop = 0;
    }
  }

  function renderOrchestratorQueue(){
    const badgeEl = $('orchTopbarBadge');
    const badgeDotEl = $('orchTopbarDot');
    const badgeTextEl = $('orchTopbarText');

    const queue = state && state.orchestratorQueue && typeof state.orchestratorQueue === 'object' ? state.orchestratorQueue : null;
    const activeId = state && typeof state.activeId === 'string' ? state.activeId : '';
    updateInputDecision();
    const pdmAnswer = $('pdmAnswer');
    if (pdmAnswer) pdmAnswer.hidden = !activeId || !!queue?.lastError || !Array.isArray(queue?.pendingHumanDecisions) ||
      !queue.pendingHumanDecisions.some(r => r && (!r.sourceChatId || r.sourceChatId === activeId));
    const allItems = queue && Array.isArray(queue.items) ? queue.items : [];
    const items = allItems.filter((it) => {
      if (!it || typeof it !== 'object') return false;
      const src = typeof it.sourceChatId === 'string' ? it.sourceChatId.trim() : '';
      return activeId ? (src || (it.slug?.startsWith('chat-') ? it.slug.slice(5) : '')) === activeId : !src;
    });
    const rawTelemetry = queue && queue.telemetry && typeof queue.telemetry === 'object' ? queue.telemetry : null;
    const telemetry = rawTelemetry && typeof rawTelemetry.chatSessionId === 'string' && rawTelemetry.chatSessionId && activeId && rawTelemetry.chatSessionId !== activeId
      ? null
      : rawTelemetry;
    const hasTelemetry = Boolean(telemetry && ((Array.isArray(telemetry.activeBallHolders) && telemetry.activeBallHolders.length > 0) || (Array.isArray(telemetry.taskSummaries) && telemetry.taskSummaries.length > 0)));
    const allPendingHreqs = queue && Array.isArray(queue.pendingHumanDecisions) ? queue.pendingHumanDecisions : [];
    const pendingHumanDecisions = allPendingHreqs.filter(h => decisionChats(h, allItems).includes(activeId));
    const lastError = queue && typeof queue.lastError === 'string' ? queue.lastError.trim() : '';
    renderDecisionBox(activeId && !lastError ? pendingHumanDecisions : []);
    const hasVisible = Boolean(queue && (items.length > 0 || pendingHumanDecisions.length > 0 || lastError || hasTelemetry));
    const queueEnabled = queue ? queue.enabled : undefined;
    if (!hasVisible) {
      primarySwarmTargetMsgId = null;
    } else {
      const entries = buildTimelineEntries((state && state.messages) || []);
      const lastEntry = entries.length > 0 ? entries[entries.length - 1] : null;
      if (Boolean(state && state.running) && (!lastEntry || !lastEntry.msg || lastEntry.msg.role !== 'assistant')) {
        primarySwarmTargetMsgId = '__pending__';
      } else {
        let latestAssistantId = null;
        for (let i = entries.length - 1; i >= 0; i -= 1) {
          const em = entries[i] && entries[i].msg;
          if (em && em.role === 'assistant') {
            latestAssistantId = em.id || ('idx-' + entries[i].idx);
            break;
          }
        }
        primarySwarmTargetMsgId = latestAssistantId;
      }
    }
    renderSwarmTelemetry(telemetry, hasVisible, items, queue, lastError, queueEnabled, pendingHumanDecisions);

    if (!hasVisible) {
      if (badgeEl) badgeEl.hidden = true;
      if (badgeTextEl) badgeTextEl.textContent = '';
      return;
    }

    let activeItem = null;
    const waits = [];
    const waitingItems = [];
    let errorItem = null;
    const holders = telemetry && Array.isArray(telemetry.activeBallHolders) ? telemetry.activeBallHolders : [];
    const holderBySlug = new Map();
    for (let i = 0; i < holders.length; i += 1) {
      const h = holders[i];
      const wid = h && h.workOrderId ? String(h.workOrderId) : '';
      if (wid && !holderBySlug.has(wid)) holderBySlug.set(wid, h);
    }
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      const slug = item && item.slug ? String(item.slug) : '';
      const stage = item && item.stage ? String(item.stage) : '';
      const meta = getOrchStageMeta(stage);
      const isItemActive = isOrchExecuting(item, queue, holderBySlug.get(slug));
      if (isItemActive && !activeItem) {
        activeItem = { slug, meta: meta.group === 'active' ? meta : { label: 'Running', cls: 'is-active', group: 'active' } };
      } else if (!isItemActive && meta.group === 'queued') waits.push(queueWait(item, queue));
      else if (!isItemActive && meta.group === 'waiting') waitingItems.push({ slug, meta });
      else if (!isItemActive && meta.group === 'error' && !errorItem) errorItem = { slug, meta };
    }
    if (!activeItem && holders.length > 0) {
      const fh = holders[0];
      activeItem = { slug: String(fh && fh.workOrderId || ''), meta: { label: String(fh && fh.stage || 'Running'), cls: 'is-active', group: 'active' } };
    }

    if (badgeEl) {
      badgeEl.hidden = Boolean(sidebarOpen);
      if (!sidebarOpen) {
        let summaryText = '';
        let badgeDotCls = 'is-queued';
        if (activeItem) {
          summaryText = 'Running: ' + activeItem.slug + ' (' + activeItem.meta.label + ')' + (waits.length ? ' · ' + queueWaitSummary(waits) : '');
          badgeDotCls = 'is-active';
        } else if (pendingHumanDecisions.length) {
          summaryText = 'Decision pending ' + pendingHumanDecisions.length;
          badgeDotCls = 'is-waiting';
        } else if (waitingItems.length > 0) {
          summaryText = waitingItems[0].meta.label + ' · ' + waitingItems[0].slug + (waitingItems.length > 1 ? ' +' + (waitingItems.length - 1) : '');
          badgeDotCls = 'is-waiting';
        } else if (errorItem || lastError) {
          summaryText = errorItem ? ('Blocked: ' + errorItem.slug) : ('Queue error: ' + lastError);
          badgeDotCls = 'is-error';
        } else if (waits.length) {
          summaryText = queueWaitSummary(waits);
          badgeDotCls = 'is-queued';
        } else if (items.length > 0) {
          const firstMeta = getOrchStageMeta(items[0] && items[0].stage);
          summaryText = firstMeta.label + ': ' + (items[0] && items[0].slug ? items[0].slug : '');
          badgeDotCls = firstMeta.cls;
        }
        if (badgeDotEl) badgeDotEl.className = 'orch-dot ' + badgeDotCls;
        if (badgeTextEl) badgeTextEl.textContent = summaryText;
      }
    }
  }

  $('sidebarToggleBtn').addEventListener('click', (e) => {
    if (e && e.stopPropagation) e.stopPropagation();
    const opening = !sidebarOpen;
    setSidebarOpen(opening, !opening, opening);
  });
  $('sidebarCloseBtn').addEventListener('click', () => {
    setSidebarOpen(false, true, false);
  });
  $('sidebarBackdrop').addEventListener('click', () => {
    if (!wideMode && sidebarOpen) setSidebarOpen(false, true, false);
  });
  function setSidebarGlobalResizeListeners(active){
    const pairs = [
      [typeof window !== 'undefined' ? window : null, ['pointermove', 'mousemove', 'pointerup', 'pointercancel', 'mouseup', 'blur'], 'win'],
      [typeof document !== 'undefined' ? document : null, ['pointermove', 'mousemove', 'pointerup', 'pointercancel', 'mouseup'], 'doc'],
    ];
    for (const [tgt, evs, tag] of pairs) {
      if (!tgt) continue;
      const handlerFor = (ev) => (ev === 'pointermove' || ev === 'mousemove' ? onSidebarResizeMove : (ev === 'blur' ? onSidebarResizeBlur : onSidebarResizeEnd));
      if (active) {
        if (typeof tgt.addEventListener !== 'function') continue;
        const canRemove = typeof tgt.removeEventListener === 'function';
        if (!canRemove) {
          if (tag === 'win' && sidebarWinResizeBound) continue;
          if (tag === 'doc' && sidebarDocResizeBound) continue;
          if (tag === 'win') sidebarWinResizeBound = true;
          else sidebarDocResizeBound = true;
        }
        for (const ev of evs) tgt.addEventListener(ev, handlerFor(ev));
      } else if (typeof tgt.removeEventListener === 'function') {
        for (const ev of evs) tgt.removeEventListener(ev, handlerFor(ev));
      }
    }
  }
  function onSidebarResizeMove(e){
    if (!sidebarResizeState || !wideMode || !sidebarOpen) return;
    if (e && typeof e.pointerId === 'number' && typeof sidebarResizeState.pointerId === 'number' && e.pointerId !== sidebarResizeState.pointerId) return;
    const clientX = e && typeof e.clientX === 'number' ? e.clientX : NaN;
    if (!isFinite(clientX)) return;
    const bounds = getSidebarWidthBounds();
    const next = clampSidebarWidth(sidebarResizeState.startWidth + (clientX - sidebarResizeState.startX), bounds);
    preferredSidebarWidth = next;
    appliedSidebarWidth = next;
    const sidebar = $('chatSidebar');
    if (sidebar && sidebar.style) sidebar.style.width = next + 'px';
    const resizer = $('sidebarResizer');
    if (resizer && typeof resizer.setAttribute === 'function') {
      resizer.setAttribute('aria-valuemin', String(bounds.min));
      resizer.setAttribute('aria-valuemax', String(bounds.max));
      resizer.setAttribute('aria-valuenow', String(next));
    }
  }
  function onSidebarResizeEnd(e){
    if (!sidebarResizeState) return;
    if (e && typeof e.pointerId === 'number' && typeof sidebarResizeState.pointerId === 'number' && e.pointerId !== sidebarResizeState.pointerId) return;
    if (e && e.type !== 'pointercancel' && typeof e.clientX === 'number' && isFinite(e.clientX)) onSidebarResizeMove(e);
    finishSidebarResize(true);
  }
  function onSidebarResizeBlur(){
    if (sidebarResizeState) finishSidebarResize(true);
  }
  function finishSidebarResize(commit){
    if (!sidebarResizeState) return;
    const st = sidebarResizeState;
    sidebarResizeState = null;
    setSidebarGlobalResizeListeners(false);
    const shell = $('appShell');
    if (shell && shell.classList) shell.classList.remove('is-resizing-sidebar');
    const resizer = $('sidebarResizer');
    if (resizer) {
      if (resizer.classList) resizer.classList.remove('is-dragging');
      if (typeof st.pointerId === 'number' && typeof resizer.releasePointerCapture === 'function') {
        try { resizer.releasePointerCapture(st.pointerId); } catch {}
      }
    }
    if (commit) persistSidebarWidth(preferredSidebarWidth);
  }
  function startSidebarResize(e){
    if (!wideMode || !sidebarOpen || sidebarResizeState) return;
    if (e && typeof e.button === 'number' && e.button !== 0) return;
    const clientX = e && typeof e.clientX === 'number' ? e.clientX : NaN;
    if (!isFinite(clientX)) return;
    if (e && typeof e.preventDefault === 'function') e.preventDefault();
    syncSidebarWidth();
    const resizer = $('sidebarResizer');
    const shell = $('appShell');
    const pointerId = e && typeof e.pointerId === 'number' ? e.pointerId : null;
    sidebarResizeState = { startX: clientX, startWidth: appliedSidebarWidth, pointerId };
    if (shell && shell.classList) shell.classList.add('is-resizing-sidebar');
    if (resizer) {
      if (resizer.classList) resizer.classList.add('is-dragging');
      if (typeof pointerId === 'number' && typeof resizer.setPointerCapture === 'function') {
        try { resizer.setPointerCapture(pointerId); } catch {}
      }
    }
    setSidebarGlobalResizeListeners(true);
  }
  bindEl('sidebarResizer', 'pointerdown', startSidebarResize);
  bindEl('sidebarResizer', 'mousedown', startSidebarResize);
  bindEl('sidebarResizer', 'dblclick', (e) => {
    if (!wideMode || !sidebarOpen) return;
    if (e && typeof e.preventDefault === 'function') e.preventDefault();
    finishSidebarResize(false);
    preferredSidebarWidth = SIDEBAR_DEFAULT_WIDTH;
    syncSidebarWidth();
    persistSidebarWidth(appliedSidebarWidth);
  });
  bindEl('sidebarResizer', 'keydown', (e) => {
    if (!e || e.isComposing || e.keyCode === 229 || !wideMode || !sidebarOpen) return;
    const bounds = getSidebarWidthBounds();
    const step = e.shiftKey ? 32 : 16;
    let next = null;
    if (e.key === 'ArrowLeft') next = appliedSidebarWidth - step;
    else if (e.key === 'ArrowRight') next = appliedSidebarWidth + step;
    else if (e.key === 'Home') next = bounds.min;
    else if (e.key === 'End') next = bounds.max;
    else if (e.key === 'Enter' || e.key === '0') next = SIDEBAR_DEFAULT_WIDTH;
    if (next === null) return;
    if (typeof e.preventDefault === 'function') e.preventDefault();
    preferredSidebarWidth = clampSidebarWidth(next, bounds);
    syncSidebarWidth();
    persistSidebarWidth(appliedSidebarWidth);
  });
  $('sessionSearch').addEventListener('input', () => {
    sessionSearchQuery = $('sessionSearch').value || '';
    renderSessionNavigator();
  });
  $('sessionSearch').addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Escape') {
      if (wideMode) {
        if (sessionSearchQuery) {
          e.preventDefault && e.preventDefault();
          e.stopPropagation && e.stopPropagation();
          clearSessionSearch();
        }
      } else if (sidebarOpen) {
        e.preventDefault && e.preventDefault();
        e.stopPropagation && e.stopPropagation();
        setSidebarOpen(false, true, false);
      }
      return;
    }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      const rows = getSessionRows();
      if (!rows.length) return;
      e.preventDefault && e.preventDefault();
      const target = e.key === 'ArrowDown' ? rows[0] : rows[rows.length - 1];
      if (target && target.focus) target.focus();
    }
  });
  function clearSessionSearch(){
    sessionSearchQuery = '';
    const searchEl = $('sessionSearch');
    if (searchEl) searchEl.value = '';
    renderSessionNavigator();
    if (searchEl && searchEl.focus) searchEl.focus();
  }
  $('sessionSearchClear').addEventListener('click', clearSessionSearch);
  $('sessionEmptyClearBtn').addEventListener('click', clearSessionSearch);
  $('sessionList').addEventListener('click', (e) => {
    const t = e && e.target;
    const renameBtn = t && t.closest ? t.closest('button.row-rename-btn') : (t && t.getAttribute && t.getAttribute('data-action') === 'rename' ? t : null);
    if (renameBtn) {
      if (e && e.stopPropagation) e.stopPropagation();
      const sid = renameBtn.getAttribute ? renameBtn.getAttribute('data-session-id') : '';
      disarmDelete(true);
      if (sid) vscode.postMessage({ type: 'renameSession', sessionId: sid });
      return;
    }
    const deleteBtn = t && t.closest ? t.closest('button.row-delete-btn') : (t && t.getAttribute && t.getAttribute('data-action') === 'delete' ? t : null);
    if (deleteBtn) {
      if (e && e.stopPropagation) e.stopPropagation();
      const sid = deleteBtn.getAttribute ? deleteBtn.getAttribute('data-session-id') : '';
      if (!sid) return;
      if (armedDeleteSessionId !== sid) {
        armDelete(sid);
        return;
      }
      disarmDelete(false);
      clearSessionDraftState(sid);
      vscode.postMessage({ type: 'deleteSession', sessionId: sid });
      return;
    }
    const row = t && t.closest ? t.closest('button.session-row') : (t && t.getAttribute && t.getAttribute('data-session-id') && !t.getAttribute('data-action') ? t : null);
    if (!row) return;
    const sid = row.getAttribute ? row.getAttribute('data-session-id') : '';
    disarmDelete(true);
    if (!wideMode) setSidebarOpen(false, true, false);
    if (sid && sid !== state.activeId) {
      if (state.activeId) { snapshotSessionDraft(state.activeId); flushDraftSave(state.activeId); }
      vscode.postMessage({ type: 'switchSession', sessionId: sid });
    }
  });
  $('sessionList').addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Escape') {
      if (armedDeleteSessionId) {
        e.preventDefault && e.preventDefault();
        e.stopPropagation && e.stopPropagation();
        disarmDelete(true);
        return;
      }
      if (!wideMode && sidebarOpen) {
        e.preventDefault && e.preventDefault();
        e.stopPropagation && e.stopPropagation();
        setSidebarOpen(false, true, false);
      }
      return;
    }
    const rows = getSessionRows();
    if (!rows.length) return;
    const activeEl = document.activeElement;
    let idx = rows.indexOf(activeEl);
    if (idx < 0 && activeEl && activeEl.getAttribute) {
      const activeSid = activeEl.getAttribute('data-session-id');
      if (activeSid) {
        idx = rows.findIndex((r) => r.getAttribute && r.getAttribute('data-session-id') === activeSid);
      }
    }
    if (e.key === 'Home') { e.preventDefault && e.preventDefault(); rows[0].focus && rows[0].focus(); return; }
    if (e.key === 'End') { e.preventDefault && e.preventDefault(); rows[rows.length - 1].focus && rows[rows.length - 1].focus(); return; }
    if (e.key === 'ArrowDown') {
      e.preventDefault && e.preventDefault();
      const next = rows[(idx + 1) % rows.length];
      if (next && next.focus) next.focus();
      return;
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault && e.preventDefault();
      if (idx <= 0) {
        const searchEl = $('sessionSearch');
        if (searchEl && searchEl.focus) searchEl.focus();
      } else {
        const prev = rows[idx - 1];
        if (prev && prev.focus) prev.focus();
      }
    }
  });
  function startNewSession(){
    disarmDelete(true);
    closeModelPopover(false);
    if (!wideMode && sidebarOpen) setSidebarOpen(false, false, false);
    if (state.activeId) { snapshotSessionDraft(state.activeId); flushDraftSave(state.activeId); }
    vscode.postMessage({ type: 'newSession' });
  }
  $('newBtn').addEventListener('click', startNewSession);
  bindEl('decisionBox', 'click', e => {
    const requestId = e.target?.dataset?.decisionId;
    if (requestId) vscode.postMessage({type:'answerPdmRequest',sessionId:state.activeId,requestId});
  });
  bindEl('pdmAnswer', 'click', () => vscode.postMessage({ type: 'answerPdmRequest', sessionId: state.activeId }));
  bindEl('topbarNewBtn', 'click', startNewSession);
  bindEl('openFlowPanelBtn', 'click', () => {
    vscode.postMessage({ type: 'openExecutionFlow' });
  });
  bindEl('orchTopbarBadge', 'click', () => {
    vscode.postMessage({ type: 'openExecutionFlow' });
  });
  document.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Escape') {
      if (inlineCommentTarget) { e.preventDefault && e.preventDefault(); e.stopPropagation && e.stopPropagation(); closeInlineCommentEditor(); return; }
      if (lightboxOpen) { e.preventDefault && e.preventDefault(); e.stopPropagation && e.stopPropagation(); closeLightbox(true); return; }
      if (modelPopoverOpen) { e.preventDefault && e.preventDefault(); e.stopPropagation && e.stopPropagation(); closeModelPopover(true); return; }
      if (!wideMode && sidebarOpen) { e.preventDefault && e.preventDefault(); setSidebarOpen(false, true, false); return; }
      if (armedDeleteSessionId) { e.preventDefault && e.preventDefault(); disarmDelete(true); }
    }
  });
  document.addEventListener('click', (e) => {
    if (!modelPopoverOpen) return;
    const t = e && e.target;
    const pop = $('modelPopover');
    const btn = $('modelPickerBtn');
    const inPop = isElementInside(pop, t) || Boolean(t && typeof t.closest === 'function' && (t.closest('#modelPopover') || t.closest('.model-popover')));
    const inBtn = isElementInside(btn, t) || t === $('modelPickerLabel') || Boolean(t && typeof t.closest === 'function' && (t.closest('#modelPickerBtn') || t.closest('.model-picker-btn')));
    if (!inPop && !inBtn) closeModelPopover(false);
  });
  function applyModelSelection(modelId){
    const nextModel = modelId || 'auto';
    closeModelPopover(false);
    if (state.running || !state.activeId) { renderModelSelect(); return; }
    state.sessionModel = nextModel;
    const sel = $('modelSelect');
    if (sel) sel.value = nextModel;
    const lbl = $('modelPickerLabel');
    if (lbl) lbl.textContent = getModelOptionLabel(nextModel);
    renderModelSelect();
    const inp = $('promptInput');
    if (inp && typeof inp.focus === 'function') inp.focus();
    vscode.postMessage({ type: 'setModel', sessionId: state.activeId, model: nextModel });
  }
  bindEl('modelPickerBtn', 'click', (e) => {
    if (e && e.stopPropagation) e.stopPropagation();
    if (state.running || !state.activeId) { closeModelPopover(false); return; }
    setModelPopoverOpen(!modelPopoverOpen, false);
  });
  bindEl('modelPopoverList', 'click', (e) => {
    const t = e && e.target;
    const opt = t && typeof t.closest === 'function'
      ? (t.closest('button.model-effort-btn') || t.closest('button.model-opt') || t.closest('button[data-model-id]'))
      : (t && typeof t.getAttribute === 'function' && t.getAttribute('data-model-id') !== null ? t : null);
    if (!opt || typeof opt.getAttribute !== 'function') return;
    applyModelSelection(opt.getAttribute('data-model-id') || 'auto');
  });
  bindEl('viewUsageBtn', 'click', () => {
    closeModelPopover(false);
    if (state.running || !state.activeId) return;
    forceFollowBottom = true;
    vscode.postMessage({ type: 'send', sessionId: state.activeId, text: '/cost', attachments: [] });
  });
  if ($('modelSelect')) {
    $('modelSelect').addEventListener('change', () => {
      if (state.running || !state.activeId) { renderModelSelect(); return; }
      const nextModel = $('modelSelect').value || 'auto';
      state.sessionModel = nextModel;
      renderModelSelect();
      vscode.postMessage({ type: 'setModel', sessionId: state.activeId, model: nextModel });
    });
  }

  $('monToggle').addEventListener('click', (e) => {
    if (e && e.stopPropagation) e.stopPropagation();
    const wasPinned = syncTimelinePinBeforeMutation();
    monExpanded = !monExpanded;
    getSessionTreeUi(state.activeId).monExpanded = monExpanded;
    $('monHistoryWrap').hidden = !monExpanded;
    if ($('monToggle').setAttribute) $('monToggle').setAttribute('aria-expanded', monExpanded ? 'true' : 'false');
    $('monToggle').textContent = 'History ' + monActivities.length + ' ' + (monExpanded ? '▾' : '▸');
    if (wasPinned) {
      pinTimelineToBottom();
      schedulePostLayoutPin();
    }
  });
  $('monitor').addEventListener('click', (e) => {
    const t = e && e.target;
    const toggleBtn = t && t.closest ? t.closest('button.act-toggle') : (t && t.getAttribute && t.getAttribute('data-tree-scope') ? t : null);
    if (toggleBtn) {
      e.preventDefault && e.preventDefault();
      if (e && e.stopPropagation) e.stopPropagation();
      toggleTreeBranch(toggleBtn, true);
      return;
    }
    const a = t && t.closest ? t.closest('a.file-link') : (t && t.getAttribute && t.getAttribute('data-file') ? t : null);
    if (a) {
      e.preventDefault && e.preventDefault();
      if (e && e.stopPropagation) e.stopPropagation();
      vscode.postMessage({ type: 'openFile', target: a.getAttribute('data-file') || '' });
    }
  });
  $('monitor').addEventListener('keydown', (e) => {
    handleTreeKeydown(e, true);
    if (e && e.stopPropagation) e.stopPropagation();
  });

  let scopeChanges = { sessionId: '', rows: [] };
  function renderScopeChanges(){
    const box = $('scopeChanges');
    if (!box) return;
    const rows = scopeChanges.sessionId === state.activeId ? scopeChanges.rows : [];
    box.hidden = !rows.length;
    box.innerHTML = rows.map(row =>
      '<div class="restore-prompt"><div class="worker-info"><strong>Permanent write scope change · '+
      esc([row.domain,row.subscope].filter(Boolean).join(' / '))+'</strong><div>'+esc(row.reason)+'</div>'+
      '<div>Replan and resubmit '+esc(row.slugs.join(', '))+'</div>'+
      '<details><summary>Additional files '+row.paths.length+'</summary>'+row.paths.map(path=>'<div>＋ '+esc(path)+'</div>').join('')+'</details></div>'+
      '<button type="button" class="wt-btn is-primary" data-scope-id="'+esc(row.id)+'">Review changes</button>'+
      '<button type="button" class="wt-btn" data-scope-id="'+esc(row.id)+'" data-reject="yes">Reject</button></div>'
    ).join('');
  }
  bindEl('scopeChanges','click',event=>{
    const id = event.target?.getAttribute?.('data-scope-id');
    const sessionId = state.activeId;
    if (sessionId === scopeChanges.sessionId && scopeChanges.rows.some(row=>row.id===id)) {
      vscode.postMessage({ type:'reviewScopeChange', sessionId, id, reject:event.target.getAttribute('data-reject')==='yes' });
    }
  });
  const projectWorkers = new Map();
  const workerLabels = new Map(Object.entries({ PENDING:'Awaiting approval', RUNNING:'Running', SUCCEEDED:'Done', FAILED:'Failed', UNKNOWN:'Result unknown', REJECTED:'Reject', RESUMABLE:'Resumable' }));
  function renderProjectWorkers(){
    const box = $('projectWorkers');
    if (!box) return;
    const rows = projectWorkers.get(state.activeId) || [];
    if (box.workerRows === rows) return;
    box.workerRows = rows;
    const visible = rows.filter(w=>!['SUCCEEDED','REJECTED'].includes(w.status));
    box.hidden = !visible.length;
    box.innerHTML = visible.map(w => {
      const action = w.status === 'PENDING' ? 'Review job' : w.status === 'RESUMABLE' ? 'Resume retrieval' : w.status === 'UNKNOWN' ? 'Fetch by ID' : '';
      const inputs = Array.isArray(w.inputs) ? w.inputs : [];
      return '<details '+(action?'open':'')+'><summary>Project worker · '+esc(w.id)+' '+esc(workerLabels.get(w.status)||'Unknown status')+'</summary>'+
        '<div class="restore-prompt"><div class="worker-info">'+
        '<div>'+esc(w.description)+' · '+esc(w.cost)+' '+esc(w.unit)+'</div>'+
        (w.detail ? '<div>'+esc(w.detail)+'</div>' : '')+
        '<details><summary>Inputs '+inputs.length+' · Destination</summary>'+inputs.map(path=>'<div>'+esc(path)+'</div>').join('')+'<div>Output '+esc(w.output)+'</div></details></div>'+
        (action ? '<button type="button" class="wt-btn is-primary" data-worker-id="'+esc(w.id)+'"'+(w.status==='UNKNOWN'?' data-recover="yes"':'')+'>'+action+'</button>' : '')+'</div></details>';
    }).join('');
  }
  bindEl('projectWorkers','click',event=>{
    const id = event.target?.getAttribute?.('data-worker-id');
    const sessionId = state.activeId;
    if (!id || !sessionId) return;
    const worker = projectWorkers.get(sessionId)?.find(w=>w.id===id);
    if ((event.target?.getAttribute?.('data-recover')==='yes') !== (worker?.status==='UNKNOWN')) return;
    if (worker && (worker.status==='PENDING'||worker.status==='RESUMABLE'||worker.status==='UNKNOWN')) {
      vscode.postMessage({ type:'reviewProjectWorker', sessionId, id, ...(worker.status==='UNKNOWN'?{recover:true}:{}) });
    }
  });
  function renderWorktreeBar(){
    const bar = $('wtBar');
    if (!bar) return;
    const wt = state && state.worktree;
    const inp = $('promptInput');
    const sendBtn = $('sendBtn');
    const isBusy = Boolean(wt && wt.busy);
    if (inp) inp.disabled = isBusy;
    if (sendBtn) sendBtn.disabled = isBusy;
    syncInlineCommentButtonsDisabled();
    const prompt = $('restorePrompt');
    if (prompt) prompt.hidden = true;
    if (!wt || !wt.slug) {
      bar.hidden = true;
      return;
    }
    bar.hidden = false;
    const parts = [wt.slug];
    if (wt.state === 'syncing') parts.push('Syncing...');
    else if (wt.state === 'merging') parts.push('Merging...');
    else if (wt.state === 'merge-failed') parts.push('Merge failed');
    else {
      const changeCount = (wt.dirtyCount || 0) + (wt.aheadCount || 0);
      parts.push(changeCount > 0 ? ('Changes ' + changeCount) : 'No changes');
      if (wt.behindMainCount > 0) parts.push('main +' + wt.behindMainCount);
    }
    const badge = $('wtBadge');
    if (badge) {
      badge.textContent = parts.join(' · ');
      badge.className = 'wt-badge' + (isBusy ? ' is-busy' : wt.state === 'merge-failed' ? ' is-error' : '');
      if (badge.setAttribute) badge.setAttribute('title', wt.branchName || wt.slug);
    }
    const lockActions = Boolean(isBusy || state.running);
    const restoreBtn = $('wtRestoreBtn');
    if (restoreBtn) {
      restoreBtn.hidden = !buildOrchSessionStateMap().get(state.activeId)?.stages.has('INTEGRATION_HELD');
      restoreBtn.disabled = lockActions;
      if (prompt) prompt.hidden = restoreBtn.hidden;
      const promptBtn = $('restorePromptBtn');
      if (promptBtn) promptBtn.disabled = lockActions;
    }
    const openBtn = $('wtOpenBtn');
    const syncBtn = $('wtSyncBtn');
    const mergeBtn = $('wtMergeBtn');
    if (openBtn) openBtn.disabled = !wt.worktreePath;
    if (syncBtn) syncBtn.disabled = lockActions;
    if (mergeBtn) mergeBtn.disabled = lockActions;
  }

  function requestRestoreReview() {
    if (!state.activeId || state.running || state.worktree?.busy || !state.worktree?.slug || $('wtRestoreBtn')?.hidden) return;
    vscode.postMessage({ type: 'reviewRestore', sessionId: state.activeId });
  }
  bindEl('wtRestoreBtn', 'click', requestRestoreReview);
  bindEl('restorePromptBtn', 'click', requestRestoreReview);
  bindEl('wtOpenBtn', 'click', () => {
    if (!state.activeId) return;
    vscode.postMessage({ type: 'openWorktree', sessionId: state.activeId });
  });
  bindEl('wtSyncBtn', 'click', () => {
    if (!state.activeId || (state.worktree && state.worktree.busy) || state.running) return;
    vscode.postMessage({ type: 'syncWorktree', sessionId: state.activeId });
  });
  bindEl('wtMergeBtn', 'click', () => {
    if (!state.activeId || (state.worktree && state.worktree.busy) || state.running) return;
    vscode.postMessage({ type: 'mergeWorktree', sessionId: state.activeId });
  });

  function send(){
    const inp = $('promptInput'), rawText = inp.value.trim();
    if ((!rawText && !pendingAttachments.length) || state.running || (state.worktree && state.worktree.busy)) return;
    const atts = serializeDraftAttachments(pendingAttachments);
    const sid = state.activeId;
    if (sid) {
      cancelDraftSaveTimer(sid);
      sessionDrafts.delete(sid);
      dirtyDraftSessions.delete(sid);
      hydratedDraftSessions.add(sid);
    }
    hideFloatingCommentTriggers();
    inp.value = '';
    updateInputDecision();
    pendingAttachments = [];
    renderAttachments();
    closeSlashMenu();
    autoResizeInput();
    forceFollowBottom = true;
    vscode.postMessage({ type: 'send', sessionId: sid, text: rawText, attachments: atts });
  }
  $('sendBtn').addEventListener('click', send);
  $('stopBtn').addEventListener('click', () => vscode.postMessage({ type: 'cancel', sessionId: state.activeId }));
  $('attachBtn').addEventListener('click', () => {
    const targetSessionId = state.activeId || '';
    vscode.postMessage({ type: 'pickFiles', ...(targetSessionId ? { sessionId: targetSessionId } : {}) });
  });
  $('attachBar').addEventListener('click', (e) => {
    const t = e && e.target;
    const rm = t && t.closest ? t.closest('button.chip-rm') : null;
    if (rm) {
      const idx = Number(rm.getAttribute('data-idx'));
      if (Number.isInteger(idx) && idx >= 0 && idx < pendingAttachments.length) { pendingAttachments.splice(idx, 1); renderAttachments(); syncActiveDraft(true); }
      return;
    }
    const previewBtn = t && t.closest ? t.closest('button[data-preview-kind]') : (t && t.getAttribute && t.getAttribute('data-preview-kind') ? t : null);
    if (previewBtn && openPreviewFromEl(previewBtn)) {
      e.preventDefault && e.preventDefault();
    }
  });
  $('slashMenu').addEventListener('click', (e) => {
    const item = e.target && e.target.closest ? e.target.closest('.slash-item') : null;
    if (item) applySlashSelection(Number(item.getAttribute('data-idx')));
  });

  bindEl('inputDecision','click',()=>{
    const ins=inputProposal();
    if(ins)proposeInput(inspectionTask(ins),ins.inspectionId);
  });
  $('promptInput').addEventListener('input', () => { updateInputDecision(); autoResizeInput(); updateSlashMenu(); syncActiveDraft(true); });
  $('promptInput').addEventListener('paste', (e) => {
    const items = e.clipboardData && e.clipboardData.items ? Array.from(e.clipboardData.items) : [];
    const mediaItem = items.find((it) => it.type && (it.type.startsWith('image/') || it.type.startsWith('video/')));
    if (mediaItem) {
      const f = mediaItem.getAsFile();
      if (f) {
        e.preventDefault();
        const rawSub = (mediaItem.type.split('/')[1] || '').split(';')[0].toLowerCase();
        const ext = rawSub === 'quicktime' ? 'mov' : rawSub === 'x-matroska' ? 'mkv' : rawSub === 'x-msvideo' ? 'avi' : (rawSub.replace(/[^a-z0-9]/gi, '') || (mediaItem.type.startsWith('video/') ? 'mp4' : 'png'));
        readFileAsInline(f, 'clipboard-' + Date.now() + '.' + ext);
      }
    }
    setTimeout(() => { autoResizeInput(); updateSlashMenu(); syncActiveDraft(true); }, 0);
  });
  $('promptInput').addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    const inp = $('promptInput');
    if (slashMatches.length > 0) {
      if (e.key === 'ArrowDown') { e.preventDefault(); slashSel = (slashSel + 1) % slashMatches.length; renderSlashMenu(); return; }
      if (e.key === 'ArrowUp') { e.preventDefault(); slashSel = (slashSel - 1 + slashMatches.length) % slashMatches.length; renderSlashMenu(); return; }
      if (e.key === 'Escape') { e.preventDefault(); closeSlashMenu(); return; }
      if (e.key === 'Tab') { e.preventDefault(); applySlashSelection(slashSel); return; }
      if (e.key === 'Enter' && !e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey) {
        const sel = slashMatches[slashSel];
        if (sel && !sel.hasArgs && inp.value.trim() === sel.cmd) { e.preventDefault(); closeSlashMenu(); send(); return; }
        e.preventDefault(); applySlashSelection(slashSel); return;
      }
    }
    if (e.key === 'ArrowUp' && !e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey && !inp.value) {
      const lastUser = (state.messages || []).filter((m) => m.role === 'user').at(-1);
      if (lastUser && lastUser.markdown) {
        e.preventDefault();
        inp.value = lastUser.markdown;
        inp.setSelectionRange(inp.value.length, inp.value.length);
        autoResizeInput();
        updateSlashMenu();
        syncActiveDraft(true);
        return;
      }
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey) { e.preventDefault(); send(); }
  });

  document.addEventListener('dragenter', (e) => { e.preventDefault(); dragDepth += 1; $('dropOverlay').classList.add('active'); });
  document.addEventListener('dragover', (e) => { e.preventDefault(); if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy'; });
  document.addEventListener('dragleave', () => { dragDepth = Math.max(0, dragDepth - 1); if (dragDepth === 0) $('dropOverlay').classList.remove('active'); });
  document.addEventListener('drop', (e) => {
    e.preventDefault(); dragDepth = 0; $('dropOverlay').classList.remove('active');
    const dt = e.dataTransfer;
    if (!dt) return;
    const rawUris = [];
    const pushUriList = (txt) => {
      if (!txt) return;
      if (txt.trim().startsWith('[')) { try { const arr = JSON.parse(txt); if (Array.isArray(arr)) { for (const u of arr) if (typeof u === 'string') rawUris.push(u); return; } } catch {} }
      for (const line of txt.split(/\\r?\\n/)) { const t = line.trim(); if (t && !t.startsWith('#')) rawUris.push(t); }
    };
    pushUriList(dt.getData('application/vnd.code.uri-list'));
    pushUriList(dt.getData('text/uri-list'));
    pushUriList(dt.getData('resourceurls'));
    const uris = Array.from(new Set(rawUris));
    if (uris.length > 0) {
      const targetSessionId = state.activeId || '';
      vscode.postMessage({ type: 'attachUris', uris, ...(targetSessionId ? { sessionId: targetSessionId } : {}) });
      return;
    }
    if (dt.files && dt.files.length > 0) {
      for (const f of Array.from(dt.files)) readFileAsInline(f, 'dropped-file');
    }
  });

  $('timeline').addEventListener('scroll', () => {
    const tl = $('timeline');
    if (!tl) return;
    timelinePinned = nearBottom();
    lastKnownScrollTop = tl.scrollTop;
    hideFloatingCommentTriggers();
  });

  if (typeof ResizeObserver === 'function') {
    const ro = new ResizeObserver(() => {
      const tl = $('timeline');
      if (!tl || !timelinePinned) return;
      if (tl.scrollTop !== lastKnownScrollTop) {
        timelinePinned = nearBottom();
        lastKnownScrollTop = tl.scrollTop;
        if (!timelinePinned) return;
      }
      pinTimelineToBottom();
    });
    ro.observe($('timeline'));
  }

  $('timeline').addEventListener('toggle', (e) => {
    const t = e && e.target;
    const det = t && t.closest ? t.closest('details.steps') : t;
    if (!det || !det.getAttribute) return;
    const msgId = det.getAttribute('data-msg-id');
    if (!msgId) return;
    const isOpen = Boolean(det.open) || (det.hasAttribute ? det.hasAttribute('open') : false);
    const ui = getSessionTreeUi(state.activeId);
    if (isOpen) ui.expandedDetails.add(msgId);
    else ui.expandedDetails.delete(msgId);
  }, true);

  function resolveMessageByIdOrIdx(msgId, rawIdx){
    const msgs = Array.isArray(state.messages) ? state.messages : [];
    let targetMsg = msgId ? msgs.find((item) => item && item.id === msgId) : null;
    if (!targetMsg && rawIdx !== null && rawIdx !== '') {
      const idxNum = Number(rawIdx);
      if (Number.isInteger(idxNum) && idxNum >= 0 && idxNum < msgs.length) targetMsg = msgs[idxNum];
    }
    return targetMsg;
  }

  function findCommentableBlock(el){
    if (!el || typeof el.closest !== 'function') return null;
    if (el.closest('#inlineCommentEditor') || el.closest('#swarmPanel') || el.closest('.swarm-panel') || el.closest('.inline-thread') || el.closest('.msg-inline-comments') || el.closest('.msg-meta') || el.closest('.msg-continuation-head') || el.closest('button') || el.closest('a')) return null;
    const msgEl = el.closest('.msg.assistant');
    if (!msgEl) return null;
    if (msgEl.classList && msgEl.classList.contains('pending')) return null;
    const bodyEl = el.closest('.msg-body');
    if (!bodyEl) return null;
    const block = el.closest('tr, pre, .code-wrap, .mermaid-wrap, blockquote, li, p, h1, h2, h3, h4');
    if (!block || !bodyEl.contains || !bodyEl.contains(block)) return null;
    if (block.tagName === 'TR' && block.closest && block.closest('thead')) return null;
    const msgHolder = block.closest('[data-msg-id]') || msgEl;
    const msgId = msgHolder && msgHolder.getAttribute ? (msgHolder.getAttribute('data-msg-id') || '') : '';
    return { block, msgId, msgEl };
  }

  function positionFloatingBtn(btn, rect, alignRight){
    const main = $('chatMain');
    if (!btn || !rect || !main || typeof main.getBoundingClientRect !== 'function' || !btn.style) return false;
    const mRect = main.getBoundingClientRect();
    const top = Math.max(44, Math.min(mRect.height - 96, rect.top - mRect.top + 2));
    if (alignRight) {
      const left = Math.max(8, Math.min(mRect.width - 42, rect.right - mRect.left - 34));
      btn.style.top = Math.round(top) + 'px';
      btn.style.left = Math.round(left) + 'px';
    } else {
      const left = Math.max(8, Math.min(mRect.width - 128, rect.left - mRect.left));
      const selTop = Math.max(44, rect.top - mRect.top - 28);
      btn.style.top = Math.round(selTop) + 'px';
      btn.style.left = Math.round(left) + 'px';
    }
    return true;
  }

  function extractBlockLabel(block){
    if (!block) return 'Text block';
    const tag = String(block.tagName || '').toUpperCase();
    if (tag === 'TR') return 'Table row';
    if (tag === 'H1' || tag === 'H2' || tag === 'H3' || tag === 'H4') return 'Heading';
    if (tag === 'LI') return 'List item';
    if (tag === 'BLOCKQUOTE') return 'Quote';
    if (block.classList && block.classList.contains('code-wrap')) return 'Code block';
    if (block.classList && block.classList.contains('mermaid-wrap')) return 'Diagram';
    return 'Paragraph';
  }

  function extractBlockQuote(block){
    if (!block) return '';
    if (block.tagName === 'TR' && block.querySelectorAll) {
      const cells = Array.from(block.querySelectorAll('th, td')).map((c) => String(c.textContent || '').trim()).filter(Boolean);
      return truncateCommentQuote(cells.join(' | '), 240);
    }
    return truncateCommentQuote(block.textContent || '', 240);
  }

  function openCommentForBlock(block, msgId, msgEl){
    if (!block) return;
    const ownerMsg = msgEl || (block.closest ? block.closest('.msg.assistant') : null);
    const ownerRoot = (block.closest && block.closest('.msg-continuation-item')) || ownerMsg;
    const blocks = ownerRoot ? listCommentableBlocks(ownerRoot) : [];
    const blockIdx = blocks.indexOf(block);
    let anchorEl = block;
    if (block.tagName === 'TR' && block.closest) {
      anchorEl = block.closest('.table-wrap') || block.closest('table') || block;
    }
    openInlineCommentEditor({
      msgId: msgId || '',
      targetKind: 'block',
      ...(blockIdx >= 0 ? { blockIndex: blockIdx } : {}),
      label: extractBlockLabel(block),
      quote: extractBlockQuote(block),
    }, anchorEl, 'after');
  }

  function updateSelectionCommentBtn(){
    const selBtn = $('selectionCommentBtn');
    if (!selBtn || typeof window === 'undefined' || typeof window.getSelection !== 'function') return;
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || !sel.rangeCount) {
      selBtn.hidden = true;
      selectionCommentState = null;
      return;
    }
    const text = String(sel.toString() || '').trim();
    if (!text) {
      selBtn.hidden = true;
      selectionCommentState = null;
      return;
    }
    const range = sel.getRangeAt(0);
    const node = range && range.commonAncestorContainer;
    const el = node && node.nodeType === 1 ? node : (node && node.parentElement ? node.parentElement : null);
    if (!el || typeof el.closest !== 'function') {
      selBtn.hidden = true;
      selectionCommentState = null;
      return;
    }
    if (el.closest('#inlineCommentEditor') || !el.closest('#timeline .msg.assistant')) {
      selBtn.hidden = true;
      selectionCommentState = null;
      return;
    }
    const msgHolder = el.closest('[data-msg-id]') || el.closest('.msg.assistant');
    const msgId = msgHolder && msgHolder.getAttribute ? (msgHolder.getAttribute('data-msg-id') || '') : '';
    const rect = typeof range.getBoundingClientRect === 'function' ? range.getBoundingClientRect() : null;
    if (!rect || (!rect.width && !rect.height)) {
      selBtn.hidden = true;
      selectionCommentState = null;
      return;
    }
    selectionCommentState = {
      msgId,
      quote: truncateCommentQuote(text, 240),
      anchorEl: msgHolder,
    };
    if (positionFloatingBtn(selBtn, rect, false)) {
      selBtn.hidden = false;
      const bBtn = $('blockCommentTrigger');
      if (bBtn) bBtn.hidden = true;
    }
  }

  bindEl('inlineCommentCloseBtn', 'click', () => closeInlineCommentEditor());
  bindEl('inlineCommentSendBtn', 'click', () => commitInlineComment());
  bindEl('inlineCommentInput', 'keydown', (e) => {
    if (!e || e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Escape') {
      e.preventDefault && e.preventDefault();
      e.stopPropagation && e.stopPropagation();
      closeInlineCommentEditor();
      return;
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.altKey) {
      e.preventDefault && e.preventDefault();
      commitInlineComment();
    }
  });
  bindEl('blockCommentTrigger', 'mousedown', (e) => {
    e && e.preventDefault && e.preventDefault();
  });
  bindEl('blockCommentTrigger', 'click', (e) => {
    e.preventDefault && e.preventDefault();
    e.stopPropagation && e.stopPropagation();
    const b = hoveredBlockEl, mid = hoveredBlockMsgId;
    if (b) openCommentForBlock(b, mid, b.closest ? b.closest('.msg.assistant') : null);
  });
  bindEl('selectionCommentBtn', 'mousedown', (e) => {
    e && e.preventDefault && e.preventDefault();
  });
  bindEl('selectionCommentBtn', 'click', (e) => {
    e.preventDefault && e.preventDefault();
    e.stopPropagation && e.stopPropagation();
    if (!selectionCommentState) return;
    const st = selectionCommentState;
    openInlineCommentEditor({
      msgId: st.msgId,
      targetKind: 'selection',
      label: 'Selection',
      quote: st.quote,
    }, st.anchorEl || null, 'append');
  });
  bindEl('timeline', 'click', (e) => {
    const t = e && e.target;
    if (t && t.closest && t.closest('.swarm-summary-card')) {
      const actionBtn = t.closest('button[data-orch-action]');
      if (actionBtn) {
        if (actionBtn.disabled) return;
        const action = actionBtn.getAttribute('data-orch-action') || '';
        const slug = actionBtn.getAttribute('data-orch-slug') || '';
        if ((action === 'approve' || action === 'retry' || action === 'cancel') && slug) {
          actionBtn.disabled = true;
          vscode.postMessage({ type: 'orchestratorAction', action, slug });
        }
      }
    }
  });
  bindEl('timeline', 'mousemove', (e) => {
    const bBtn = $('blockCommentTrigger');
    if (!bBtn || selectionCommentState) return;
    const hit = findCommentableBlock(e && e.target);
    if (!hit) return;
    if (hoveredBlockEl === hit.block && !bBtn.hidden) return;
    const rect = typeof hit.block.getBoundingClientRect === 'function' ? hit.block.getBoundingClientRect() : null;
    if (!rect || rect.height < 14 || rect.width < 40) return;
    hoveredBlockEl = hit.block;
    hoveredBlockMsgId = hit.msgId;
    if (positionFloatingBtn(bBtn, rect, true)) bBtn.hidden = false;
  });
  bindEl('chatMain', 'mouseleave', () => {
    const bBtn = $('blockCommentTrigger');
    if (bBtn) bBtn.hidden = true;
    hoveredBlockEl = null;
    hoveredBlockMsgId = '';
  });
  if (document.addEventListener) {
    document.addEventListener('mouseup', () => { setTimeout(updateSelectionCommentBtn, 0); });
  }

  $('timeline').addEventListener('click', (e) => {
    const monEl = $('monitor');
    if (monEl && isElementInside(monEl, e && e.target)) return;
    const t = e && e.target;
    const jumpBtn = t && t.closest ? t.closest('button[data-jump-msg-id], button[data-jump-swarm]') : null;
    if (jumpBtn && jumpBtn.getAttribute) {
      e.preventDefault && e.preventDefault();
      const targetMsgId = jumpBtn.getAttribute('data-jump-msg-id') || '';
      const targetSwarm = jumpBtn.getAttribute('data-jump-swarm') === 'true';
      const el = targetMsgId ? findMessageContainerById(targetMsgId) : (targetSwarm ? $('swarmPanel') : null);
      if (el) {
        if (typeof el.scrollIntoView === 'function') {
          try { el.scrollIntoView({ behavior: 'smooth', block: 'center' }); } catch {}
        }
        if (el.classList && typeof el.classList.add === 'function') {
          el.classList.remove('is-jump-flash');
          void el.offsetWidth;
          el.classList.add('is-jump-flash');
          setTimeout(() => { try { el.classList.remove('is-jump-flash'); } catch {} }, 1250);
        }
      }
      return;
    }
    const editCmtBtn = t && t.closest ? t.closest('button[data-comment-edit-id]') : (t && t.getAttribute && t.getAttribute('data-comment-edit-id') ? t : null);
    if (editCmtBtn) {
      e.preventDefault && e.preventDefault();
      editCommentById(editCmtBtn.getAttribute('data-comment-edit-id') || '');
      return;
    }
    const rmCmtBtn = t && t.closest ? t.closest('button[data-comment-remove-id]') : (t && t.getAttribute && t.getAttribute('data-comment-remove-id') ? t : null);
    if (rmCmtBtn) {
      e.preventDefault && e.preventDefault();
      removeCommentById(rmCmtBtn.getAttribute('data-comment-remove-id') || '');
      return;
    }
    const batchBtn = t && t.closest ? t.closest('button[data-batch-action]') : (t && t.getAttribute && t.getAttribute('data-batch-action') ? t : null);
    if (batchBtn) {
      e.preventDefault && e.preventDefault();
      const bAction = batchBtn.getAttribute('data-batch-action') || '';
      const bId = batchBtn.getAttribute('data-batch-id') || '';
      if (bId && (bAction === 'promote' || bAction === 'discard')) {
        vscode.postMessage({ type: bAction === 'promote' ? 'batchPromote' : 'batchDiscard', batchId: bId });
      }
      return;
    }
    const threadReplyBtn = t && t.closest ? t.closest('button[data-thread-reply]') : (t && t.getAttribute && t.getAttribute('data-thread-reply') ? t : null);
    if (threadReplyBtn) {
      e.preventDefault && e.preventDefault();
      const rawBi = threadReplyBtn.getAttribute('data-block-index');
      const bi = rawBi !== null && rawBi !== '' && Number.isInteger(Number(rawBi)) ? Number(rawBi) : undefined;
      const threadBox = threadReplyBtn.closest ? threadReplyBtn.closest('.inline-thread') : threadReplyBtn;
      openInlineCommentEditor({
        msgId: threadReplyBtn.getAttribute('data-msg-id') || '',
        targetKind: threadReplyBtn.getAttribute('data-comment-kind') || 'message',
        taskSlug: threadReplyBtn.getAttribute('data-comment-task') || '',
        ...(bi !== undefined ? { blockIndex: bi } : {}),
        label: threadReplyBtn.getAttribute('data-comment-label') || 'Comment',
        quote: threadReplyBtn.getAttribute('data-comment-quote') || '',
      }, threadBox, 'append');
      return;
    }
    const swarmCmtBtn = t && t.closest ? t.closest('button.swarm-row-comment-btn') : (t && t.getAttribute && t.getAttribute('data-comment-kind') === 'swarm-row' ? t : null);
    if (swarmCmtBtn) {
      e.preventDefault && e.preventDefault();
      const label = swarmCmtBtn.getAttribute ? (swarmCmtBtn.getAttribute('data-comment-label') || 'Execution flow row') : 'Execution flow row';
      const quote = swarmCmtBtn.getAttribute ? (swarmCmtBtn.getAttribute('data-comment-quote') || '') : '';
      const taskSlug = swarmCmtBtn.getAttribute ? (swarmCmtBtn.getAttribute('data-comment-task') || '') : '';
      const ownerMsg = swarmCmtBtn.closest ? swarmCmtBtn.closest('.msg.assistant') : null;
      const ownerMsgId = ownerMsg && ownerMsg.getAttribute ? (ownerMsg.getAttribute('data-msg-id') || '') : '';
      const turnPanel = swarmCmtBtn.closest ? swarmCmtBtn.closest('.swarm-panel.is-turn-panel') : null;
      const anchorEl = turnPanel && turnPanel.querySelector ? (turnPanel.querySelector('.swarm-table-wrap') || turnPanel) : $('swarmTableWrap');
      openInlineCommentEditor({
        msgId: ownerMsgId,
        targetKind: 'swarm-row',
        taskSlug,
        label,
        quote,
      }, anchorEl, 'after');
      return;
    }
    const msgCmtBtn = t && t.closest ? t.closest('button.comment-msg-btn') : (t && t.classList && t.classList.contains('comment-msg-btn') ? t : null);
    if (msgCmtBtn) {
      e.preventDefault && e.preventDefault();
      const kind = msgCmtBtn.getAttribute ? (msgCmtBtn.getAttribute('data-comment-kind') || 'message') : 'message';
      const msgId = msgCmtBtn.getAttribute ? (msgCmtBtn.getAttribute('data-msg-id') || '') : '';
      const rawIdx = msgCmtBtn.getAttribute ? msgCmtBtn.getAttribute('data-msg-idx') : null;
      const targetMsg = resolveMessageByIdOrIdx(msgId, rawIdx);
      const quote = targetMsg ? truncateCommentQuote(targetMsg.markdown || '', 220) : '';
      const repSlug = targetMsg && targetMsg.orchestratorReport && targetMsg.orchestratorReport.slug ? targetMsg.orchestratorReport.slug : '';
      const label = kind === 'report' ? (repSlug ? ('Completion report · ' + repSlug) : 'Task completion report') : 'Response';
      const anchorEl = kind === 'report'
        ? (msgCmtBtn.closest ? msgCmtBtn.closest('.msg-continuation-item') : null)
        : (msgCmtBtn.closest ? msgCmtBtn.closest('.msg.assistant') : null);
      openInlineCommentEditor({
        msgId: (targetMsg && targetMsg.id) || msgId,
        targetKind: kind,
        taskSlug: repSlug,
        label,
        quote,
      }, anchorEl, 'append');
      return;
    }
    const toggleBtn = t && t.closest ? t.closest('button.act-toggle') : (t && t.getAttribute && t.getAttribute('data-tree-scope') ? t : null);
    if (toggleBtn) {
      e.preventDefault && e.preventDefault();
      toggleTreeBranch(toggleBtn, false);
      return;
    }
    const mermaidToggleBtn = t && t.closest ? t.closest('button.mermaid-toggle-btn') : (t && t.classList && t.classList.contains('mermaid-toggle-btn') ? t : null);
    if (mermaidToggleBtn) {
      e.preventDefault && e.preventDefault();
      const wrap = mermaidToggleBtn.closest('.mermaid-wrap');
      const canvas = wrap ? wrap.querySelector('.mermaid-canvas') : null;
      const srcPre = wrap ? wrap.querySelector('.mermaid-source') : null;
      if (canvas && srcPre) {
        const showSource = Boolean(srcPre.hidden) || (srcPre.hasAttribute ? srcPre.hasAttribute('hidden') : false);
        if (showSource) {
          canvas.setAttribute && canvas.setAttribute('hidden', '');
          canvas.hidden = true;
          srcPre.removeAttribute && srcPre.removeAttribute('hidden');
          srcPre.hidden = false;
          mermaidToggleBtn.textContent = 'Show diagram';
          mermaidToggleBtn.setAttribute && mermaidToggleBtn.setAttribute('aria-pressed', 'true');
        } else {
          srcPre.setAttribute && srcPre.setAttribute('hidden', '');
          srcPre.hidden = true;
          canvas.removeAttribute && canvas.removeAttribute('hidden');
          canvas.hidden = false;
          mermaidToggleBtn.textContent = 'Code';
          mermaidToggleBtn.setAttribute && mermaidToggleBtn.setAttribute('aria-pressed', 'false');
        }
      }
      return;
    }
    const copyBtn = t && t.closest ? t.closest('button.copy-code-btn') : null;
    if (copyBtn) {
      e.preventDefault && e.preventDefault();
      const wrap = copyBtn.closest('.code-wrap, .mermaid-wrap') || copyBtn.closest('.code-wrap') || copyBtn.closest('.mermaid-wrap');
      const codeEl = wrap ? wrap.querySelector('pre code') : null;
      const codeText = codeEl ? (codeEl.textContent || '') : '';
      copyTextWithFeedback(codeText, copyBtn);
      return;
    }
    const inputBtn = t && t.closest ? t.closest('button[data-input-id]') : null;
    if(inputBtn){
      proposeInput(inputBtn.getAttribute('data-input-task'),inputBtn.getAttribute('data-input-id'));
      return;
    }
    const qualityBtn = t && t.closest ? t.closest('button[data-quality-change]') : null;
    if (qualityBtn) {
      vscode.postMessage({ type: 'reviewQualityChange', id: qualityBtn.getAttribute('data-quality-change'), sessionId: state.activeId });
      return;
    }
    const copyMsgBtn = t && t.closest ? t.closest('button.copy-msg-btn') : (t && t.classList && t.classList.contains('copy-msg-btn') ? t : null);
    if (copyMsgBtn) {
      e.preventDefault && e.preventDefault();
      const msgId = copyMsgBtn.getAttribute ? (copyMsgBtn.getAttribute('data-msg-id') || '') : '';
      const rawIdx = copyMsgBtn.getAttribute ? copyMsgBtn.getAttribute('data-msg-idx') : null;
      const targetMsg = resolveMessageByIdOrIdx(msgId, rawIdx);
      if (targetMsg) copyTextWithFeedback(targetMsg.markdown || '', copyMsgBtn);
      return;
    }
    const revertPromptBtn = t && t.closest ? t.closest('button.revert-prompt-btn') : (t && t.classList && t.classList.contains('revert-prompt-btn') ? t : null);
    if (revertPromptBtn) {
      e.preventDefault && e.preventDefault();
      if (state.running || revertPromptBtn.disabled) return;
      const slug = revertPromptBtn.getAttribute ? (revertPromptBtn.getAttribute('data-revert-slug') || '') : '';
      if (slug) vscode.postMessage({ type: 'promptRevert', slug, sessionId: state.activeId });
      return;
    }
    const suggestedCmdBtn = t && t.closest ? t.closest('button.suggested-cmd-btn') : (t && t.classList && t.classList.contains('suggested-cmd-btn') ? t : null);
    if (suggestedCmdBtn) {
      e.preventDefault && e.preventDefault();
      if (state.running || suggestedCmdBtn.disabled) return;
      const cmd = suggestedCmdBtn.getAttribute ? (suggestedCmdBtn.getAttribute('data-cmd') || '') : '';
      if (cmd) vscode.postMessage({ type: 'runSuggestedCommand', command: cmd, sessionId: state.activeId });
      return;
    }
    const taskGuardBtn = t && t.closest ? t.closest('button.task-guard-btn') : (t && t.classList && t.classList.contains('task-guard-btn') ? t : null);
    if (taskGuardBtn) {
      e.preventDefault && e.preventDefault();
      const action = taskGuardBtn.getAttribute ? (taskGuardBtn.getAttribute('data-guard-action') || '') : '';
      if (action === 'switch') {
        const ownerSessionId = taskGuardBtn.getAttribute ? (taskGuardBtn.getAttribute('data-owner-session-id') || '') : '';
        if (ownerSessionId) vscode.postMessage({ type: 'switchSession', sessionId: ownerSessionId });
      } else if (action === 'adopt') {
        if (state.running || taskGuardBtn.disabled) return;
        const slug = taskGuardBtn.getAttribute ? (taskGuardBtn.getAttribute('data-slug') || '') : '';
        const pendingCommand = taskGuardBtn.getAttribute ? (taskGuardBtn.getAttribute('data-pending-cmd') || '') : '';
        if (slug) vscode.postMessage({ type: 'adoptTaskOwnership', slug, sessionId: state.activeId, pendingCommand });
      }
      return;
    }
    const extBtn = t && t.closest ? t.closest('button.media-open-ext-btn') : (t && t.classList && t.classList.contains('media-open-ext-btn') ? t : null);
    if (extBtn) {
      e.preventDefault && e.preventDefault();
      const target = extBtn.getAttribute ? (extBtn.getAttribute('data-file') || '') : '';
      if (target) vscode.postMessage({ type: 'openFile', target });
      return;
    }
    const previewBtn = t && t.closest ? t.closest('button[data-preview-kind]') : (t && t.getAttribute && t.getAttribute('data-preview-kind') ? t : null);
    if (previewBtn && openPreviewFromEl(previewBtn)) {
      e.preventDefault && e.preventDefault();
      return;
    }
    const a = t && t.closest ? t.closest('a.file-link') : (t && t.classList && t.classList.contains('file-link') ? t : null);
    if (a) { e.preventDefault && e.preventDefault(); vscode.postMessage({ type: 'openFile', target: a.getAttribute('data-file') || '' }); }
  });
  $('timeline').addEventListener('keydown', (e) => {
    const monEl = $('monitor');
    if (monEl && isElementInside(monEl, e && e.target)) return;
    handleTreeKeydown(e, false);
  });

  function bindEl(id, ev, cb){ const el = $(id); if (el && el.addEventListener) el.addEventListener(ev, cb); }
  bindEl('lightboxCloseBtn', 'click', () => closeLightbox(true));
  bindEl('lightboxBackdrop', 'click', () => closeLightbox(true));
  bindEl('mediaLightbox', 'click', (e) => { if (e && e.target === $('mediaLightbox')) closeLightbox(true); });
  bindEl('lightboxOpenBtn', 'click', () => { if (lightboxFileTarget) vscode.postMessage({ type: 'openFile', target: lightboxFileTarget }); });
  bindEl('lightboxErrorOpenBtn', 'click', () => { if (lightboxFileTarget) vscode.postMessage({ type: 'openFile', target: lightboxFileTarget }); });

  window.addEventListener('message', (ev) => {
    const msg = ev.data || {};
    if (msg.type === 'scopeChanges') {
      scopeChanges = { sessionId: msg.sessionId, rows: Array.isArray(msg.rows) ? msg.rows : [] };
      renderScopeChanges();
      return;
    }
    if (msg.type === 'projectWorkers') {
      if (!msg.sessionId || !Array.isArray(msg.workers)) return;
      const rows = msg.workers.filter(w=>w && w.sessionId===msg.sessionId && typeof w.id==='string');
      if (JSON.stringify(projectWorkers.get(msg.sessionId)) !== JSON.stringify(rows)) projectWorkers.set(msg.sessionId, rows);
      if (state.activeId === msg.sessionId) renderProjectWorkers();
      return;
    }
    if (msg.type === 'state') {
      const wasPinned = syncTimelinePinBeforeMutation();
      const wasRunning = state.running;
      const prevActiveId = prevRenderedActiveId;
      const sameSession = Boolean(prevActiveId && msg.activeId === prevActiveId);
      streamGeneration += 1;
      cancelPendingStreamRaf();
      if (!sameSession) {
        cancelPendingPinRaf();
        closeModelPopover(false);
        if (prevActiveId) {
          const prevStillExists = Array.isArray(msg.sessions) && msg.sessions.some((s) => s && s.id === prevActiveId);
          if (prevStillExists) { snapshotSessionDraft(prevActiveId); flushDraftSave(prevActiveId); }
          else { clearSessionDraftState(prevActiveId); }
        }
      }
      state = msg;
      prevRenderedActiveId = msg.activeId || null;
      pruneSessionDrafts(msg.sessions, msg.activeId, msg.runningIds);
      pruneSessionComments(msg.sessions, msg.activeId, msg.runningIds);
      if (!sameSession) {
        const nextId = msg.activeId || null;
        if (!nextId) {
          applyComposerDraft({ text: '', attachments: [] });
        } else if (sessionDrafts.has(nextId) || hydratedDraftSessions.has(nextId)) {
          applyComposerDraft(sessionDrafts.get(nextId) || { text: '', attachments: [] });
        } else {
          const incomingDraft = normalizeLocalDraft(msg.draft);
          const curSnap = snapshotComposerDraft();
          hydratedDraftSessions.add(nextId);
          dirtyDraftSessions.delete(nextId);
          if (!prevActiveId && !incomingDraft.text && !incomingDraft.attachments.length && (curSnap.text || curSnap.attachments.length > 0)) {
            storeDraftForSession(nextId, curSnap);
          } else {
            storeDraftForSession(nextId, incomingDraft);
            applyComposerDraft(incomingDraft);
          }
        }
      }
      pendingStreamBlocks = Array.isArray(msg.streamBlocks) ? msg.streamBlocks.slice() : parseHtmlToBlocks(msg.streamHtml || '');
      pendingStreamHtml = typeof msg.streamHtml === 'string' && msg.streamHtml ? msg.streamHtml : pendingStreamBlocks.join('\\n');
      pendingStreamSessionId = msg.running ? (msg.activeId || null) : null;
      renderOrchestratorQueue();
      renderSessionNavigator();
      renderWorktreeBar();
      renderScopeChanges();
      renderProjectWorkers();
      renderModelSelect();
      pruneSessionTreeUi(msg.sessions, msg.activeId, msg.runningIds);
      const treeUi = getSessionTreeUi(msg.activeId);
      if (!sameSession) lastActsSig = '';
      if (msg.running) {
        runStart = msg.startedAt || Date.now();
        if (!wasRunning || !sameSession || msg.lastEventAt) lastEventAt = msg.lastEventAt || Date.now();
        monActivities = msg.activities || [];
        monLabel = msg.statusLabel || 'Waiting to start...';
        monHeartbeat = msg.heartbeat || null;
        monHeartbeatLink = msg.heartbeatLink || null;
        monLogLinks = msg.logLinks && typeof msg.logLinks === 'object' ? msg.logLinks : {};
        if (sameSession && !wasRunning) {
          treeUi.monExpanded = false;
          clearLiveCollapsedBranches(treeUi);
        }
        monExpanded = treeUi.monExpanded;
        ensureMonTimer();
      } else {
        monActivities = [];
        monHeartbeat = null;
        monHeartbeatLink = null;
        monLogLinks = {};
        treeUi.monExpanded = false;
        clearLiveCollapsedBranches(treeUi);
        monExpanded = false;
      }
      updateMeter();
      const followAfterState = !sameSession || forceFollowBottom || wasPinned;
      renderTimeline(sameSession, wasPinned);
      renderMonitor(followAfterState);
      renderCommentTray();
      syncInlineCommentButtonsDisabled();
      if (followAfterState) {
        pinTimelineToBottom();
        schedulePostLayoutPin();
      }
    } else if (msg.type === 'status') {
      if (msg.sessionId && msg.sessionId !== state.activeId) return;
      if (!msg.isFallbackPoll) lastEventAt = Date.now();
      else if (typeof msg.lastEventAt === 'number' && msg.lastEventAt > 0) lastEventAt = msg.lastEventAt;
      monLabel = msg.label || monLabel;
      if (msg.startedAt) runStart = msg.startedAt;
      if (Array.isArray(msg.activities)) monActivities = msg.activities;
      if ('heartbeat' in msg) monHeartbeat = msg.heartbeat || null;
      if ('heartbeatLink' in msg) monHeartbeatLink = msg.heartbeatLink || null;
      if (msg.logLinks && typeof msg.logLinks === 'object') monLogLinks = msg.logLinks;
      ensureMonTimer();
      renderMonitor();
    } else if (msg.type === 'streamDelta') {
      if (msg.sessionId && msg.sessionId !== state.activeId) return;
      if (!state.running || !streamBodyEl) return;
      const wasPinned = syncTimelinePinBeforeMutation();
      lastEventAt = Date.now();
      monLabel = 'Receiving response...';
      monHeartbeat = null;
      monHeartbeatLink = null;
      monQuiet = false;
      const hasBlocks = Array.isArray(msg.blocks);
      if (hasBlocks) pendingStreamBlocks = msg.blocks.slice();
      else if (typeof msg.html === 'string') pendingStreamBlocks = parseHtmlToBlocks(msg.html);
      if (typeof msg.html === 'string') pendingStreamHtml = msg.html;
      else if (hasBlocks) pendingStreamHtml = pendingStreamBlocks.join('\\n');
      pendingStreamSessionId = msg.sessionId || state.activeId || null;
      renderMonitor(wasPinned);
      if (!rafPending) {
        rafPending = true;
        const scheduledGen = streamGeneration;
        const scheduledSessionId = pendingStreamSessionId;
        const scheduledBodyEl = streamBodyEl;
        const id = requestAnimationFrame(() => {
          if (scheduledGen !== streamGeneration) return;
          rafPending = false;
          rafId = 0;
          if (!state.running || scheduledBodyEl !== streamBodyEl || (scheduledSessionId && scheduledSessionId !== state.activeId)) return;
          applyPendingStreamToDom();
        });
        if (rafPending) rafId = id;
      }
    } else if (msg.type === 'context') {
      if (msg.sessionId && msg.sessionId !== state.activeId) return;
      state.contextTokens = msg.contextTokens || 0;
      if (typeof msg.autoRotateTokens === 'number') state.autoRotateTokens = msg.autoRotateTokens;
      updateMeter();
    } else if (msg.type === 'attachmentsAdded') {
      const targetSid = typeof msg.sessionId === 'string' && msg.sessionId ? msg.sessionId : '';
      if (targetSid && targetSid !== state.activeId) {
        const exists = Array.isArray(state.sessions) && state.sessions.some((s) => s && s.id === targetSid);
        if (exists) {
          const prev = sessionDrafts.get(targetSid);
          const cur = normalizeLocalDraft(prev);
          mergeAttachmentsInto(cur.attachments, msg.attachments);
          hydratedDraftSessions.add(targetSid);
          storeDraftForSession(targetSid, cur);
          if (!draftsMatch(prev, cur)) {
            dirtyDraftSessions.add(targetSid);
            flushDraftSave(targetSid);
          }
        }
      } else {
        addAttachments(msg.attachments);
      }
    }
  });
  function flushAllDirtyDrafts(){
    if (state.activeId) snapshotSessionDraft(state.activeId);
    for (const sid of Array.from(dirtyDraftSessions.values())) {
      flushDraftSave(sid);
    }
  }
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('resize', handleViewportResize);
    window.addEventListener('beforeunload', flushAllDirtyDrafts);
    window.addEventListener('pagehide', flushAllDirtyDrafts);
  }
  syncSidebarLayout(false, false);
  autoResizeInput();
  vscode.postMessage({ type: 'ready' });
})();
</script>
</body>
</html>`;
}
