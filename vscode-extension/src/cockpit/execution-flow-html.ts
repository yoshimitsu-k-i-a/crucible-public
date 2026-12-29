import { chatDecisionScopeScript } from '../chat/chat-decision-scope.js';
import { queueWaitScript } from '../orchestration/queue-wait.js';
import { cockpitCss, cockpitMarkup, cockpitScript } from './cockpit-view.js';

export function buildExecutionFlowHtml(nonce: string): string {
  const csp = `default-src 'none'; img-src data:; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}';`;
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Crucible: Development dashboard</title>
<style nonce="${nonce}">
*{box-sizing:border-box}
:root{
  --tm-bg:var(--vscode-editor-background,#14171c);
  --tm-surface:var(--vscode-editorWidget-background,rgba(127,127,127,.07));
  --tm-side:var(--vscode-sideBar-background,#171b21);
  --tm-card:var(--vscode-editorWidget-background,#1f252e);
  --tm-border:var(--vscode-panel-border,rgba(127,127,127,.28));
  --tm-border-soft:rgba(127,127,127,.18);
  --tm-fg:var(--vscode-editor-foreground,var(--vscode-foreground,#e6edf3));
  --tm-muted:var(--vscode-descriptionForeground,#93a1b5);
  --tm-blue:var(--vscode-charts-blue,#3794ff);
  --tm-link:var(--vscode-textLink-foreground,#60b0ff);
  --tm-green:var(--vscode-testing-iconPassed,var(--vscode-charts-green,#4ec9b0));
  --tm-warn:var(--vscode-editorWarning-foreground,#cca700);
  --tm-err:var(--vscode-errorForeground,#f48771);
  --tm-purple:var(--vscode-charts-purple,#b180d7);
  --tm-orange:var(--vscode-charts-orange,#d18616);
}
html,body{margin:0;padding:0;min-height:100%;background:var(--tm-bg);color:var(--tm-fg);font-family:var(--vscode-font-family,-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif);font-size:13px;line-height:1.45}
body{overflow-x:hidden;overflow-y:auto}
code,.mono{font-family:var(--vscode-editor-font-family,ui-monospace,SFMono-Regular,Menlo,Consolas,monospace);font-variant-numeric:tabular-nums}
code{font-size:11.5px;background:rgba(127,127,127,.14);padding:1px 4px;border-radius:4px}
button,input,select,textarea{font-family:inherit;color:inherit}
button:focus-visible,input:focus-visible,select:focus-visible,textarea:focus-visible{outline:1.5px solid var(--vscode-focusBorder,#3794ff);outline-offset:1px}
[hidden]{display:none !important}
@keyframes crucibleSpin{0%{transform:rotate(0deg)}100%{transform:rotate(360deg)}}
@keyframes tmPulse{0%,100%{opacity:1}50%{opacity:.38}}
@media (prefers-reduced-motion:reduce){.swarm-stage-spinner,.live-dot{animation:none !important}.topo-packet{display:none}}

/* Shell & collapsible left nav rail */
.tm-shell{display:flex;flex-direction:row;min-height:100vh;width:100%;max-width:1520px;margin:0 auto;min-width:0}
.tm-nav-aside{width:54px;flex-shrink:0;background:var(--tm-side);border-right:1px solid var(--tm-border);display:flex;flex-direction:column;transition:width .14s ease}
.tm-nav-aside.is-expanded{width:208px}
.tm-nav-top{display:flex;align-items:center;justify-content:center;gap:8px;padding:10px 8px;border-bottom:1px solid var(--tm-border-soft)}
.tm-nav-aside.is-expanded .tm-nav-top{justify-content:flex-start;padding:10px 12px}
.tm-nav-brand{font-size:12px;font-weight:700;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;display:none}
.tm-nav-aside.is-expanded .tm-nav-brand{display:inline}
.tm-nav-toggle{border:none;background:transparent;color:var(--tm-muted);cursor:pointer;padding:4px;border-radius:6px;display:inline-flex;align-items:center;justify-content:center}
.tm-nav-toggle:hover{background:rgba(127,127,127,.14);color:var(--tm-fg)}
.tm-nav-rail{display:flex;flex-direction:column;gap:2px;padding:6px}
.tm-nav-btn{position:relative;border:none;background:transparent;color:var(--tm-muted);cursor:pointer;border-radius:6px;padding:8px;display:flex;align-items:center;justify-content:center;gap:9px;font-size:12px;text-align:left;min-width:0}
.tm-nav-aside.is-expanded .tm-nav-btn{justify-content:flex-start;padding:8px 10px}
.tm-nav-btn:hover{background:rgba(127,127,127,.1);color:var(--tm-fg)}
.tm-nav-btn.is-active{background:rgba(127,127,127,.16);color:var(--tm-fg);font-weight:600}
.tm-nav-btn.is-active::before{content:'';position:absolute;left:0;top:7px;bottom:7px;width:3px;border-radius:999px;background:var(--tm-blue)}
.tm-nav-label{display:none;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.tm-nav-aside.is-expanded .tm-nav-label{display:inline}
.tm-nav-foot{display:none;margin-top:auto;padding:10px 12px;border-top:1px solid var(--tm-border-soft);font-size:11px;color:var(--tm-muted)}
.tm-nav-aside.is-expanded .tm-nav-foot{display:block}
.tm-nav-foot-title{font-weight:600;color:var(--tm-fg);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}

@media (max-width:900px){
  .tm-shell{flex-direction:column}
  .tm-nav-aside,.tm-nav-aside.is-expanded{width:100%;border-right:none;border-bottom:1px solid var(--tm-border)}
  .tm-nav-top{justify-content:flex-start;padding:8px 12px}
  .tm-nav-brand{display:inline}
  .tm-nav-rail{flex-direction:row;flex-wrap:wrap;padding:6px 8px}
  .tm-nav-btn,.tm-nav-aside.is-expanded .tm-nav-btn{padding:6px 10px}
  .tm-nav-btn.is-active::before{left:8px;right:8px;top:auto;bottom:0;width:auto;height:2.5px}
  .tm-nav-label{display:inline}
  .tm-nav-foot,.tm-nav-aside.is-expanded .tm-nav-foot{display:none}
}

.tm-main-col{flex:1;min-width:0;display:flex;flex-direction:column;gap:10px;padding:10px 14px 26px}
.flow-header{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;padding:8px 12px;border:1px solid var(--tm-border);border-radius:10px;background:var(--tm-surface);min-width:0}
.flow-header-left{display:flex;align-items:center;gap:8px;min-width:0;flex:1;flex-wrap:wrap}
.flow-title-lead{display:inline-flex;align-items:center;gap:7px;flex-shrink:0}
.flow-title{font-size:14px;font-weight:700;letter-spacing:.02em;white-space:nowrap}
.flow-chat-title{font-size:11.5px;padding:1px 8px;border-radius:999px;border:1px solid rgba(127,127,127,.24);background:rgba(127,127,127,.1);max-width:240px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.flow-wt-chip{font-family:var(--vscode-editor-font-family,Consolas,monospace);font-size:11px;padding:1px 8px;border-radius:999px;border:1px solid rgba(55,148,255,.35);background:rgba(55,148,255,.1);color:var(--tm-link);max-width:200px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.flow-header-actions{display:flex;align-items:center;gap:6px;flex-shrink:0;flex-wrap:wrap}
.btn{border:1px solid var(--tm-border);border-radius:6px;padding:4px 10px;font-size:11.5px;line-height:1.3;cursor:pointer;background:rgba(127,127,127,.1);color:var(--tm-fg);white-space:nowrap;transition:background .12s ease,border-color .12s ease}
.btn:hover:not(:disabled){background:rgba(127,127,127,.2);border-color:var(--vscode-focusBorder,#3794ff)}
.btn:disabled{opacity:.48;cursor:not-allowed}
.btn-primary{background:var(--vscode-button-background,#0e639c);color:var(--vscode-button-foreground,#fff);border-color:transparent}
.btn-primary:hover:not(:disabled){background:var(--vscode-button-hoverBackground,#1177bb)}
.btn-danger{border-color:rgba(244,135,113,.6);background:rgba(244,135,113,.18);font-weight:700}
.btn-danger:hover:not(:disabled){background:rgba(244,135,113,.28)}
.btn-icon{padding:4px 8px;min-width:28px}
.tm-seg{display:inline-flex;align-items:center;gap:2px;padding:2px;border-radius:7px;border:1px solid var(--tm-border);background:rgba(127,127,127,.08)}
.tm-seg-btn,.swarm-seg-btn{border:none;border-radius:5px;padding:3px 9px;font-size:11.5px;font-weight:500;line-height:1.35;cursor:pointer;background:transparent;color:var(--tm-muted);white-space:nowrap}
.tm-seg-btn:hover,.swarm-seg-btn:hover{background:rgba(127,127,127,.16);color:var(--tm-fg)}
.tm-seg-btn.is-active,.swarm-seg-btn.is-active{background:rgba(55,148,255,.22);color:var(--tm-fg);font-weight:600}

/* Global status & intervention banner */
.tm-banner{border-radius:10px;border:1px solid var(--tm-border);padding:8px 12px;display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;font-size:12px;background:rgba(127,127,127,.08)}
.tm-banner.is-error{border-color:rgba(244,135,113,.65);background:rgba(244,135,113,.11)}
.tm-banner.is-active{border-color:rgba(55,148,255,.55);background:rgba(55,148,255,.1)}
.tm-banner.is-ok{border-color:rgba(78,201,176,.55);background:rgba(78,201,176,.1)}
.tm-banner-main{display:flex;flex-direction:column;gap:2px;min-width:0;flex:1}
.tm-banner-head{display:flex;align-items:center;gap:7px;flex-wrap:wrap;min-width:0}
.tm-banner-title{font-weight:700}
.tm-banner.is-error .tm-banner-title{color:var(--tm-err)}
.tm-banner.is-active .tm-banner-title{color:var(--tm-link)}
.tm-banner.is-ok .tm-banner-title{color:var(--tm-green)}
.tm-banner-sub{font-size:11.5px;color:var(--tm-muted);overflow-wrap:anywhere}
.tm-banner-actions{display:flex;align-items:center;gap:6px;flex-wrap:wrap;flex-shrink:0}

.orch-dot{width:8px;height:8px;border-radius:50%;flex-shrink:0;display:inline-block;background:var(--tm-blue)}
.orch-dot.is-active{background:var(--tm-blue)}
.orch-dot.is-waiting{background:var(--tm-warn)}
.orch-dot.is-error{background:var(--tm-err)}
.orch-dot.is-done{background:var(--tm-green)}
.orch-dot.is-queued{background:var(--tm-muted);opacity:.72}
.live-dot{animation:tmPulse 1.5s ease-in-out infinite}
.orch-queue-banner{font-size:11.5px;line-height:1.4;padding:6px 10px;border-radius:8px;border:1px solid var(--tm-border);background:rgba(204,167,0,.1);color:var(--tm-warn)}
.orch-queue-banner.is-error{background:var(--vscode-inputValidation-errorBackground,rgba(244,135,113,.16));border-color:var(--vscode-inputValidation-errorBorder,rgba(244,135,113,.6));color:var(--tm-err)}
.swarm-ball-chip{font-size:11px;font-weight:600;padding:2px 10px;border-radius:999px;border:1px solid var(--tm-border);background:var(--tm-bg);color:var(--tm-muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:100%}
.swarm-ball-chip.is-active{border-color:rgba(55,148,255,.55);color:var(--tm-fg);background:rgba(55,148,255,.16)}
.flow-empty{padding:48px 20px;border:1px dashed var(--tm-border);border-radius:12px;text-align:center;color:var(--tm-muted);display:flex;flex-direction:column;gap:8px;align-items:center}
.flow-empty-title{font-size:14px;font-weight:600;color:var(--tm-fg)}
.flow-empty-desc{font-size:12px}

.swarm-body{display:flex;flex-direction:column;gap:12px;min-width:0}
.tm-panel{display:flex;flex-direction:column;gap:12px;min-width:0}
.tm-card{border:1px solid var(--tm-border);border-radius:12px;background:var(--tm-surface);padding:12px 14px;display:flex;flex-direction:column;gap:10px;min-width:0}
.tm-card-head{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;padding-bottom:8px;border-bottom:1px solid var(--tm-border-soft);min-width:0}
.tm-card-title{font-size:15px;font-weight:700;letter-spacing:.01em;margin:0}
.tm-card-sub{font-size:11.5px;color:var(--tm-muted)}
.tm-toolbar{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;min-width:0}
.tm-select{border:1px solid var(--tm-border);border-radius:6px;padding:4px 8px;font-size:11.5px;background:var(--tm-bg);color:var(--tm-fg);max-width:100%}
.tm-search{border:1px solid var(--tm-border);border-radius:6px;padding:4px 9px;font-size:12px;background:var(--tm-bg);color:var(--tm-fg);min-width:180px;max-width:280px;flex:1}

/* Topology master-detail grid */
.swarm-flow-board{display:flex;flex-direction:column;gap:10px;min-width:0}
.swarm-flow-grid{display:grid;grid-template-columns:minmax(0,1.85fr) minmax(280px,1fr);gap:12px;align-items:stretch;min-width:0}
@media (max-width:960px){.swarm-flow-grid{grid-template-columns:1fr}}
.tm-topo-left{display:flex;flex-direction:column;gap:8px;min-width:0}
.tm-svg-box{border:1px solid var(--tm-border-soft);border-radius:10px;background:var(--tm-bg);padding:8px;min-width:0;overflow:hidden}
.tm-svg-resp{width:100%;height:auto;display:block}
.tm-svg-node{cursor:pointer}
.tm-svg-node:hover rect.tm-node-box,.tm-svg-node:hover circle.tm-node-dot{stroke-width:2.6}
.tm-svg-edge-pill{cursor:pointer}
.tm-svg-edge-pill:hover rect.tm-edge-pill-bg{stroke-width:2.2;filter:brightness(1.15)}
.tm-svg-edge-pill.is-selected rect.tm-edge-pill-bg{stroke:var(--tm-fg);stroke-width:2.3}
.tm-findings-list{display:flex;flex-direction:column;gap:6px;max-height:360px;overflow-y:auto;padding-right:2px}
.tm-finding-item{border:1px solid var(--tm-border-soft);border-left:3px solid var(--tm-border);border-radius:7px;background:var(--tm-surface);padding:7px 9px;display:flex;flex-direction:column;gap:4px;font-size:11.5px;overflow-wrap:anywhere}
.tm-finding-item.is-error{border-left-color:var(--tm-err)}
.tm-finding-item.is-warn{border-left-color:var(--tm-warn)}
.tm-finding-item.is-active{border-left-color:var(--tm-blue)}
.tm-finding-item.is-ok{border-left-color:var(--tm-green)}
.tm-finding-head{display:flex;align-items:flex-start;justify-content:space-between;gap:6px;flex-wrap:nowrap}
.tm-finding-meta{display:flex;align-items:center;gap:5px;flex-wrap:wrap;min-width:0;flex:1}
.tm-finding-head .swarm-row-comment-btn{flex-shrink:0}
.tm-finding-detail{font-size:11px;color:var(--tm-muted);line-height:1.45;overflow-wrap:anywhere;white-space:pre-wrap}
.tm-svg-hour{cursor:pointer}
.tm-svg-hour:hover rect.tm-hour-hit{fill:rgba(127,127,127,.1)}
.tm-causal-bar{border:1px solid var(--tm-border-soft);border-radius:8px;background:var(--tm-bg);padding:7px 10px;display:flex;flex-wrap:wrap;align-items:center;gap:6px;font-size:11.5px}
.tm-causal-chip{font-family:var(--vscode-editor-font-family,monospace);padding:2px 7px;border-radius:5px;border:1px solid var(--tm-border);background:var(--tm-surface);font-weight:600;max-width:100%;overflow-wrap:anywhere}
.tm-causal-chip.is-error{border-color:rgba(244,135,113,.6);color:var(--tm-err)}
.tm-causal-chip.is-active{border-color:rgba(55,148,255,.55);color:var(--tm-link)}
.tm-causal-chip.is-ok{border-color:rgba(78,201,176,.55);color:var(--tm-green)}
.tm-causal-chip.is-warn{border-color:rgba(204,167,0,.55);color:var(--tm-warn)}

.tm-lane-strip{display:flex;flex-direction:column;gap:6px;min-width:0}
.tm-lane-row{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;padding:6px 10px;border-radius:8px;border:1px solid var(--tm-border-soft);background:var(--tm-bg);font-size:11.5px;min-width:0}
.tm-lane-row.is-active{border-color:rgba(55,148,255,.45);background:rgba(55,148,255,.06)}
.tm-lane-row.is-error{border-color:rgba(244,135,113,.5);background:rgba(244,135,113,.06)}
.tm-lane-row.is-waiting{border-color:rgba(204,167,0,.45);background:rgba(204,167,0,.06)}
.tm-lane-main{display:flex;align-items:center;gap:6px;flex-wrap:wrap;min-width:0;flex:1}
.tm-lane-reason{width:100%;font-size:11px;color:var(--tm-muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}

.tm-topo-right{border:2px solid var(--tm-border);border-radius:10px;background:var(--tm-bg);padding:12px;display:flex;flex-direction:column;justify-content:space-between;gap:10px;font-size:12px;min-width:0}
.tm-topo-right.is-error{border-color:var(--tm-err)}
.tm-topo-right.is-active{border-color:var(--tm-blue)}
.tm-topo-right.is-ok{border-color:var(--tm-green)}
.tm-topo-right.is-warn{border-color:var(--tm-warn)}
.tm-topo-right.is-purple{border-color:var(--tm-purple)}
.tm-rp-head{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;padding-bottom:7px;border-bottom:1px solid var(--tm-border-soft)}
.tm-rp-title{font-weight:700;font-size:13px}
.tm-rp-scope{font-size:11px;padding:1px 7px;border-radius:5px;border:1px solid var(--tm-border);background:var(--tm-surface);color:var(--tm-muted)}
.tm-rp-box{border:1px solid var(--tm-border-soft);border-radius:8px;background:var(--tm-surface);padding:8px 10px;display:flex;flex-direction:column;gap:4px;font-size:11.5px;overflow-wrap:anywhere}
.tm-rp-kv{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:4px 0;border-bottom:1px solid var(--tm-border-soft)}
.tm-rp-kv:last-child{border-bottom:none}
.tm-rp-k{color:var(--tm-muted)}
.tm-rp-v{font-family:var(--vscode-editor-font-family,monospace);font-weight:600;text-align:right;overflow-wrap:anywhere}
.tm-rp-actions{display:flex;flex-wrap:wrap;gap:6px;padding-top:8px;border-top:1px solid var(--tm-border-soft)}
.tm-rp-actions .btn{flex:1;text-align:center}

/* 4 Control loop comparison cards */
.tm-loop-grid{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:10px;min-width:0}
@media (max-width:1080px){.tm-loop-grid{grid-template-columns:repeat(2,minmax(0,1fr))}}
@media (max-width:600px){.tm-loop-grid{grid-template-columns:1fr}}
.tm-loop-card{border:1px solid var(--tm-border);border-radius:10px;background:var(--tm-surface);padding:10px 12px;display:flex;flex-direction:column;gap:7px;font-size:11.5px;min-width:0}
.tm-loop-title{font-weight:700;font-size:12px}
.tm-loop-title.is-blue{color:var(--tm-blue)}
.tm-loop-title.is-green{color:var(--tm-green)}
.tm-loop-title.is-purple{color:var(--tm-purple)}
.tm-loop-title.is-warn{color:var(--tm-warn)}
.tm-loop-desc{color:var(--tm-muted);font-size:11px}
.tm-loop-metrics{display:flex;flex-direction:column;gap:3px;padding-top:6px;border-top:1px solid var(--tm-border-soft)}
.tm-loop-row{display:flex;justify-content:space-between;gap:6px}
.tm-loop-row span:first-child{color:var(--tm-muted)}

/* Pills & buttons */
.orch-item-slug{min-width:0;font-size:12px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-family:var(--vscode-editor-font-family,Consolas,monospace)}
.orch-stage-pill,.swarm-status-pill,.tm-pill{display:inline-flex;align-items:center;padding:1px 7px;border-radius:999px;font-size:10.5px;font-weight:600;line-height:1.35;border:1px solid rgba(127,127,127,.28);background:rgba(127,127,127,.1);white-space:nowrap}
.orch-stage-pill.is-active,.swarm-status-pill.is-running,.tm-pill.is-active{background:rgba(55,148,255,.18);border-color:rgba(55,148,255,.6);color:var(--tm-link)}
.orch-stage-pill.is-waiting,.swarm-status-pill.is-blocked,.tm-pill.is-warn{background:rgba(204,167,0,.16);border-color:rgba(204,167,0,.55);color:var(--tm-warn)}
.orch-stage-pill.is-error,.swarm-status-pill.is-failed,.tm-pill.is-error{background:rgba(244,135,113,.18);border-color:rgba(244,135,113,.6);color:var(--tm-err)}
.orch-stage-pill.is-done,.swarm-status-pill.is-passed,.tm-pill.is-ok{background:rgba(78,201,176,.18);border-color:rgba(78,201,176,.55);color:var(--tm-green)}
.orch-stage-pill.is-queued{opacity:.82}
.orch-item-actions{display:inline-flex;align-items:center;gap:4px;flex-shrink:0}
.orch-action-btn,.swarm-group-btn{border:1px solid var(--tm-border);border-radius:5px;padding:2px 8px;font-size:11px;line-height:1.3;cursor:pointer;background:rgba(127,127,127,.1);color:var(--tm-fg)}
.orch-action-btn:hover:not(:disabled),.swarm-group-btn:hover:not(:disabled){background:rgba(127,127,127,.22)}
.orch-action-btn.is-approve{background:var(--vscode-button-background,#0e639c);color:var(--vscode-button-foreground,#fff);border-color:transparent}
.orch-action-btn.is-cancel{padding:2px 6px;opacity:.8}
.orch-action-btn.is-cancel:hover:not(:disabled){color:var(--tm-err);border-color:rgba(244,135,113,.5)}
.swarm-stage-spinner{width:10px;height:10px;border-radius:50%;display:inline-block;flex-shrink:0;border:2px solid rgba(55,148,255,.28);border-top-color:var(--tm-blue);transform-origin:center;animation:crucibleSpin .75s linear infinite}

/* Performance tab: 4 AI-native resource cards */
.tm-perf-layout{display:grid;grid-template-columns:216px minmax(0,1fr);gap:12px;align-items:start;min-width:0}
@media (max-width:980px){.tm-perf-layout{grid-template-columns:1fr}}
.tm-res-list{display:flex;flex-direction:column;gap:6px;min-width:0}
@media (max-width:980px){.tm-res-list{display:grid;grid-template-columns:repeat(2,minmax(0,1fr))}}
@media (max-width:540px){.tm-res-list{grid-template-columns:1fr}}
.tm-res-btn{text-align:left;width:100%;border:1px solid var(--tm-border-soft);border-radius:10px;background:var(--tm-surface);padding:8px 10px;display:flex;align-items:center;gap:8px;cursor:pointer;min-width:0}
.tm-res-btn:hover{background:rgba(127,127,127,.12)}
.tm-res-btn.is-active{background:rgba(55,148,255,.12);border-color:var(--tm-blue)}
.tm-res-thumb{width:54px;height:36px;flex-shrink:0;border-radius:4px;border:1px solid var(--tm-border-soft);background:var(--tm-bg);display:block}
.tm-res-meta{min-width:0;flex:1;display:flex;flex-direction:column;gap:2px}
.tm-res-title{font-size:12px;font-weight:700;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.tm-res-sub{font-size:11px;color:var(--tm-muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.tm-res-sub.is-error{color:var(--tm-err)}
.tm-res-sub.is-ok{color:var(--tm-green)}
.tm-res-sub.is-active{color:var(--tm-link)}

/* KPI / compare / tiles */
.tm-kpi-grid{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:8px;min-width:0}
@media (max-width:720px){.tm-kpi-grid{grid-template-columns:repeat(2,minmax(0,1fr))}}
.tm-kpi-card{border:1px solid var(--tm-border-soft);border-radius:8px;background:var(--tm-bg);padding:8px 10px;display:flex;flex-direction:column;gap:2px;min-width:0}
.tm-kpi-card.is-warn{border-color:rgba(204,167,0,.55);background:rgba(204,167,0,.09)}
.tm-kpi-card.is-error{border-color:rgba(244,135,113,.6);background:rgba(244,135,113,.09)}
.tm-kpi-k{font-size:11px;color:var(--tm-muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.tm-kpi-v{font-family:var(--vscode-editor-font-family,monospace);font-size:15px;font-weight:700}
.tm-kpi-sub{font-size:11px;color:var(--tm-muted)}
.tm-compare-box{border:1px solid var(--tm-border);border-radius:10px;background:var(--tm-bg);padding:10px 12px;display:flex;flex-direction:column;gap:8px;font-size:11.5px;min-width:0}
.tm-tile-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px;min-width:0}
@media (max-width:1100px){.tm-tile-grid{grid-template-columns:repeat(2,minmax(0,1fr))}}
@media (max-width:640px){.tm-tile-grid{grid-template-columns:1fr}}
.tm-tile{border:1px solid var(--tm-border);border-radius:10px;background:var(--tm-bg);padding:10px 12px;display:flex;flex-direction:column;gap:7px;cursor:pointer;min-width:0}
.tm-tile:hover{border-color:var(--tm-fg)}
.tm-tile.is-error{border:2px solid var(--tm-err)}
.tm-tile.is-active{border-color:var(--tm-blue)}
.tm-tile.is-selected{box-shadow:0 0 0 1.5px var(--tm-blue)}
.tm-tile.is-muted{opacity:.76}
.tm-tile-head{display:flex;align-items:center;justify-content:space-between;gap:6px;min-width:0}
.tm-tile-name{display:flex;align-items:center;gap:6px;min-width:0;font-family:var(--vscode-editor-font-family,monospace);font-size:12px;font-weight:700;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.tm-tile-svg{width:100%;height:52px;display:block;border-radius:4px;border:1px solid var(--tm-border-soft);background:var(--tm-side)}
.tm-stage-strip{display:grid;grid-template-columns:repeat(6,minmax(0,1fr));gap:4px}
.tm-stage-seg{display:flex;flex-direction:column;align-items:center;gap:2px;font-size:10px;color:var(--tm-muted)}
.tm-stage-bar{width:100%;height:5px;border-radius:999px;background:rgba(127,127,127,.2)}
.tm-stage-bar.is-done{background:var(--tm-green)}
.tm-stage-bar.is-active{background:var(--tm-blue);animation:tmPulse 1.5s ease-in-out infinite}
.tm-stage-bar.is-fail{background:var(--tm-err)}
.tm-stage-bar.is-wait{background:var(--tm-warn)}
.tm-stage-bar.is-halt{background:var(--tm-muted);opacity:.6}
.tm-tile-foot{display:flex;align-items:center;justify-content:space-between;gap:6px;padding-top:6px;border-top:1px solid var(--tm-border-soft);font-size:11px;color:var(--tm-muted)}

/* Tables & strict purple-slate load heatmap scale (RED = anomaly ONLY) */
.swarm-table-toolbar{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;min-width:0}
.swarm-table-caption-wrap{display:inline-flex;align-items:center;gap:6px;min-width:0;flex-wrap:wrap}
.swarm-table-caption{font-size:12px;font-weight:700}
.swarm-scroll-hint{font-size:10px;opacity:.75;padding:1px 6px;border-radius:999px;border:1px solid var(--tm-border);background:rgba(127,127,127,.08);white-space:nowrap}
.swarm-table-shell{position:relative;min-width:0;max-width:100%}
.swarm-table-shell::before,.swarm-table-shell::after{content:'';position:absolute;top:1px;bottom:1px;width:24px;pointer-events:none;opacity:0;transition:opacity .15s ease;z-index:2}
.swarm-table-shell::before{left:1px;background:linear-gradient(to right,var(--tm-bg),transparent)}
.swarm-table-shell::after{right:1px;background:linear-gradient(to left,var(--tm-bg),transparent)}
.swarm-table-shell.has-overflow-left::before,.swarm-table-shell.has-overflow-right::after{opacity:.92}
.swarm-table-wrap{max-width:100%;overflow-x:auto;border:1px solid var(--tm-border);border-radius:10px;background:var(--tm-bg)}
.swarm-table{border-collapse:collapse;width:100%;font-size:11.5px;font-variant-numeric:tabular-nums}
.swarm-table th,.swarm-table td{padding:6px 10px;border-bottom:1px solid var(--tm-border-soft);text-align:left;white-space:nowrap}
.swarm-table th.num,.swarm-table td.num{text-align:right}
.swarm-table thead th{position:sticky;top:0;background:var(--tm-surface);font-weight:600;border-bottom:1px solid var(--tm-border)}
.swarm-table tbody tr:last-child td{border-bottom:none}
.swarm-table tbody tr:hover td:not(.swarm-group-key-cell){background:rgba(127,127,127,.07)}
.swarm-table tr.swarm-group-row{background:rgba(127,127,127,.055)}
.swarm-table tr.swarm-group-row td{font-weight:600}
.swarm-table td.swarm-group-key-cell{vertical-align:top;padding-top:7px;border-right:1px solid var(--tm-border-soft);border-bottom:1px solid var(--tm-border);background:rgba(127,127,127,.035)}
.swarm-table td.swarm-group-key-cell.is-hotspot{border-left:2.5px solid var(--tm-warn)}
.swarm-table tr.swarm-group-end td{border-bottom:1px solid var(--tm-border)}
.swarm-group-key-meta{display:block;margin-top:2px;font-size:10px;font-weight:500;color:var(--tm-muted)}
.swarm-key-ix-row{display:flex;flex-wrap:wrap;gap:3px;margin-top:4px;white-space:normal}
.swarm-key-ix-chip,.swarm-inline-ix{display:inline-flex;align-items:center;padding:0 5px;border-radius:999px;font-size:9.5px;font-weight:600;border:1px solid var(--tm-border);background:rgba(127,127,127,.1);white-space:nowrap}
.swarm-key-ix-chip.is-warn,.swarm-inline-ix{border-color:rgba(204,167,0,.5);background:rgba(204,167,0,.14);color:var(--tm-warn)}
.swarm-key-ix-chip.is-hot{border-color:rgba(244,135,113,.55);background:rgba(244,135,113,.15);color:var(--tm-err)}
.swarm-inline-ix{margin-left:5px}
.swarm-table td.swarm-metric-td{padding:4px 8px}
.swarm-bar-cell{position:relative;display:flex;align-items:center;justify-content:flex-end;min-width:68px;padding:2px 6px;border-radius:4px;overflow:hidden}
.swarm-bar-svg{position:absolute;inset:0;width:100%;height:100%;pointer-events:none;z-index:0}
.swarm-bar-val{position:relative;z-index:1}
.swarm-bar-fill{fill:rgba(177,128,215,.22)}
.swarm-bar-fill.is-load-1{fill:rgba(177,128,215,.12)}
.swarm-bar-fill.is-load-2{fill:rgba(177,128,215,.2)}
.swarm-bar-fill.is-load-3{fill:rgba(177,128,215,.28)}
.swarm-bar-fill.is-load-4{fill:rgba(177,128,215,.36)}
.swarm-bar-fill.is-load-5{fill:rgba(177,128,215,.44)}
.swarm-bar-fill.is-warn{fill:rgba(204,167,0,.24)}
.swarm-act-col{text-align:center !important;padding:4px 8px !important;white-space:nowrap}
.swarm-row-comment-btn{background:transparent;color:var(--tm-muted);border:1px solid transparent;border-radius:4px;padding:2px 6px;font-size:12px;cursor:pointer}
.swarm-row-comment-btn:hover{background:rgba(55,148,255,.16);border-color:rgba(55,148,255,.45);color:var(--tm-fg)}
.swarm-proc-tag{display:inline-flex;align-items:center;padding:1px 7px;border-radius:5px;font-size:10.5px;font-weight:600;background:rgba(127,127,127,.14);border:1px solid rgba(127,127,127,.26)}
.tm-load-1{background:rgba(177,128,215,.08)}
.tm-load-2{background:rgba(177,128,215,.15)}
.tm-load-3{background:rgba(177,128,215,.22)}
.tm-load-4{background:rgba(177,128,215,.3)}
.tm-load-5{background:rgba(177,128,215,.38)}
.tm-legend-note{display:flex;flex-wrap:wrap;justify-content:space-between;gap:8px;font-size:11px;color:var(--tm-muted)}
.tm-c-err{color:var(--tm-err);font-weight:700}
.tm-c-warn{color:var(--tm-warn);font-weight:700}
.tm-c-ok{color:var(--tm-green);font-weight:700}
.tm-c-blue{color:var(--tm-link);font-weight:700}
.tm-c-purple{color:var(--tm-purple);font-weight:700}
.tm-c-muted{color:var(--tm-muted)}

/* Git hero & batch cards */
.tm-git-hero{border:2px solid var(--tm-border);border-radius:10px;padding:10px 12px;display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;background:rgba(127,127,127,.07)}
.tm-git-hero.is-error{border-color:var(--tm-err);background:rgba(244,135,113,.1)}
.tm-git-hero.is-active{border-color:var(--tm-blue);background:rgba(55,148,255,.1)}
.tm-git-hero.is-ok{border-color:var(--tm-green);background:rgba(78,201,176,.1)}
.tm-batch-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}
@media (max-width:720px){.tm-batch-grid{grid-template-columns:1fr}}
.tm-batch-card{border:1px solid var(--tm-border);border-radius:10px;background:var(--tm-bg);padding:10px 12px;display:flex;flex-direction:column;gap:8px;font-size:11.5px;min-width:0;overflow-wrap:anywhere}
.tm-rank-list{border:1px solid var(--tm-border);border-radius:10px;overflow:hidden;background:var(--tm-bg)}
.tm-rank-row{display:grid;grid-template-columns:minmax(110px,2fr) minmax(80px,2fr) 90px 82px;gap:10px;align-items:center;padding:7px 10px;border-bottom:1px solid var(--tm-border-soft);font-size:11.5px}
.tm-rank-row:last-child{border-bottom:none}
.tm-rank-svg{width:100%;height:10px;display:block;border-radius:4px;background:rgba(127,127,127,.14)}
.tm-attach-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px}
@media (max-width:680px){.tm-attach-grid{grid-template-columns:1fr}}
.tm-attach-card{border:1px solid var(--tm-border);border-radius:8px;background:var(--tm-bg);padding:8px 10px;font-size:11.5px;display:flex;flex-direction:column;gap:4px}
.tm-note-box{border:1px solid var(--tm-border-soft);border-radius:8px;background:var(--tm-bg);padding:8px 10px;font-size:11.5px;color:var(--tm-muted)}

/* Comment box, Sub-stage & Logs */
.flow-comment-box{padding:10px 12px;border-radius:10px;border:1px solid rgba(55,148,255,.45);background:rgba(55,148,255,.06);display:flex;flex-direction:column;gap:7px}
.flow-comment-head{display:flex;align-items:center;justify-content:space-between;gap:8px}
.flow-comment-tag{font-size:11.5px;font-weight:700;color:var(--tm-link)}
.flow-comment-quote{font-size:11px;padding:4px 8px;border-left:2.5px solid rgba(55,148,255,.5);background:rgba(127,127,127,.08);border-radius:0 5px 5px 0;opacity:.88}
.flow-comment-input{width:100%;min-height:54px;resize:vertical;padding:6px 9px;border-radius:7px;border:1px solid var(--vscode-input-border,var(--tm-border));background:var(--vscode-input-background,var(--tm-bg));color:var(--vscode-input-foreground,var(--tm-fg));font-family:inherit;font-size:12px;line-height:1.45}
.flow-comment-actions{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}
.flow-comment-hint{font-size:10.5px;color:var(--tm-muted)}
.swarm-sub-section,.swarm-log-section{display:flex;flex-direction:column;gap:6px;min-width:0}
.swarm-sub-wrap{border:1px solid var(--tm-border);border-radius:10px;background:var(--tm-bg);overflow-x:auto}
.swarm-log-toolbar{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;min-width:0}
.swarm-log-toggle{display:inline-flex;align-items:center;gap:6px;border:none;background:transparent;padding:2px 4px;border-radius:5px;cursor:pointer;color:var(--tm-fg);font-size:12px;font-weight:700}
.swarm-log-toggle:hover{background:rgba(127,127,127,.14)}
.swarm-log-count{font-weight:500;color:var(--tm-muted);font-variant-numeric:tabular-nums}
.swarm-log-wrap{max-height:420px;overflow-y:auto;overflow-x:hidden;border:1px solid var(--tm-border);border-radius:10px;background:var(--tm-bg)}
.swarm-log-wrap.is-compact{max-height:none;overflow:hidden;cursor:pointer}
.swarm-log-list{display:flex;flex-direction:column;list-style:none;margin:0;padding:0}
.swarm-log-item{display:flex;align-items:flex-start;gap:8px;padding:6px 10px;border-bottom:1px solid var(--tm-border-soft);border-left:3px solid transparent;min-width:0;font-size:11.5px;line-height:1.35}
.swarm-log-item:last-child{border-bottom:none}
.swarm-log-item.is-decision{background:rgba(127,127,127,.03);border-left-color:rgba(55,148,255,.55)}
.swarm-log-item.is-warn{border-left-color:var(--tm-warn)}
.swarm-log-item.is-error{border-left-color:var(--tm-err)}
.swarm-log-item.is-success{border-left-color:var(--tm-green)}
.swarm-log-item.is-compact-preview{align-items:center;border-bottom:none}
.swarm-log-more-pill{font-size:10px;font-weight:600;padding:1px 8px;border-radius:999px;border:1px solid var(--tm-border);background:rgba(127,127,127,.1);white-space:nowrap;flex-shrink:0}
.swarm-log-time{font-size:10.5px;color:var(--tm-muted);font-variant-numeric:tabular-nums;white-space:nowrap;flex-shrink:0;padding-top:1px}
.swarm-log-actor{display:inline-flex;align-items:center;justify-content:center;min-width:20px;height:20px;padding:0 5px;border-radius:5px;font-size:10px;font-weight:700;background:rgba(127,127,127,.18);border:1px solid var(--tm-border);flex-shrink:0}
.swarm-log-actor.is-h{background:rgba(244,135,113,.2);border-color:rgba(244,135,113,.55);color:var(--tm-err)}
.swarm-log-actor.is-o{background:rgba(204,167,0,.18);border-color:rgba(204,167,0,.5);color:var(--tm-warn)}
.swarm-log-actor.is-q{background:rgba(177,128,215,.2);border-color:rgba(177,128,215,.5);color:var(--tm-purple)}
.swarm-log-actor.is-a{background:rgba(55,148,255,.18);border-color:rgba(55,148,255,.5);color:var(--tm-link)}
.swarm-log-main{flex:1;min-width:0;display:flex;flex-direction:column;gap:2px}
.swarm-log-head{display:flex;align-items:center;gap:6px;flex-wrap:wrap;min-width:0}
.swarm-log-title{font-weight:600;overflow-wrap:anywhere}
.swarm-log-wo{font-family:var(--vscode-editor-font-family,monospace);font-size:10.5px;padding:0 5px;border-radius:4px;background:rgba(127,127,127,.12)}
.swarm-log-dur{font-size:10.5px;color:var(--tm-muted);font-variant-numeric:tabular-nums;white-space:nowrap}
.swarm-log-detail{font-size:11px;color:var(--tm-muted);overflow-wrap:anywhere}
.swarm-log-empty{padding:14px;font-size:11.5px;color:var(--tm-muted);text-align:center}
.tm-trail-row{display:flex;flex-wrap:wrap;align-items:center;gap:4px;font-size:11px}
.tm-trail-pill{font-family:var(--vscode-editor-font-family,monospace);padding:1px 6px;border-radius:4px;border:1px solid var(--tm-border);background:var(--tm-surface);white-space:nowrap}
.tm-trail-pill.is-error{border-color:rgba(244,135,113,.6);color:var(--tm-err);background:rgba(244,135,113,.12);font-weight:600}
.tm-trail-pill.is-active{border-color:rgba(55,148,255,.6);color:var(--tm-link);background:rgba(55,148,255,.12);font-weight:600}
.tm-trail-pill.is-warn{border-color:rgba(204,167,0,.55);color:var(--tm-warn);background:rgba(204,167,0,.12)}
.tm-svg-txt{font-size:12px;fill:var(--tm-fg)}
.tm-svg-muted{font-size:12px;fill:var(--tm-muted)}
${cockpitCss}
</style>
</head>
<body>
${cockpitMarkup}
<div class="tm-shell" id="oldFlow" hidden>
  <aside class="tm-nav-aside" id="tmNavAside" aria-label="Execution flow menu">
    <div class="tm-nav-top">
      <button type="button" class="tm-nav-toggle" id="tmNavToggle" title="Expand / collapse menu" aria-label="Expand or collapse menu">
        <svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" aria-hidden="true"><path d="M3 5h14M3 10h14M3 15h14"/></svg>
      </button>
      <span class="tm-nav-brand">Crucible execution flow</span>
    </div>
    <nav class="tm-nav-rail" id="tmNavRail" role="tablist" aria-label="Dashboard tabs">
      <button type="button" class="tm-nav-btn is-active" role="tab" aria-selected="true" data-nav="topo" title="Topology">
        <svg width="17" height="17" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 4a2 2 0 1 0 0 4 2 2 0 0 0 0-4zM4 14a2 2 0 1 0 0 4 2 2 0 0 0 0-4zm12 0a2 2 0 1 0 0 4 2 2 0 0 0 0-4zM8.6 7.4L5.4 12.6m6-5.2l3.2 5.2M6 16h8"/></svg>
        <span class="tm-nav-label">Topology</span>
      </button>
      <button type="button" class="tm-nav-btn" role="tab" aria-selected="false" data-nav="proc" title="Processes">
        <svg width="17" height="17" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 5h6v6H4zM12 5h4v4h-4zM4 13h4v3H4zM11 12h5v4h-5z"/></svg>
        <span class="tm-nav-label">Processes</span>
      </button>
      <button type="button" class="tm-nav-btn" role="tab" aria-selected="false" data-nav="perf" title="Performance">
        <svg width="17" height="17" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 13l4-4 3 3 4-7 3 5"/></svg>
        <span class="tm-nav-label">Performance</span>
      </button>
      <button type="button" class="tm-nav-btn" role="tab" aria-selected="false" data-nav="roles" title="By role">
        <svg width="17" height="17" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 10a3 3 0 1 0 0-6 3 3 0 0 0 0 6zm-6 7a6 6 0 0 1 12 0"/></svg>
        <span class="tm-nav-label">By role</span>
      </button>
      <button type="button" class="tm-nav-btn" role="tab" aria-selected="false" data-nav="hist" title="History">
        <svg width="17" height="17" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 12a8 8 0 1 0 2-5.3M4 4v4h4M10 6v4l3 2"/></svg>
        <span class="tm-nav-label">History</span>
      </button>
      <button type="button" class="tm-nav-btn" role="tab" aria-selected="false" data-nav="details" title="Details">
        <svg width="17" height="17" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 5h10M5 10h10M5 15h6"/></svg>
        <span class="tm-nav-label">Details</span>
      </button>
    </nav>
    <div class="tm-nav-foot">
      <div class="tm-nav-foot-title" id="tmNavFootTitle">Crucible</div>
      <div class="mono" id="tmNavFootMeta">Waiting</div>
    </div>
  </aside>

  <div class="tm-main-col">
    <header class="flow-header">
      <div class="flow-header-left">
        <span class="flow-title-lead">
          <span class="orch-dot is-queued" id="swarmDot" aria-hidden="true"></span>
          <span class="flow-title" id="flowHeading">Execution flow</span>
        </span>
        <span class="flow-chat-title" id="flowChatTitle" hidden></span>
        <span class="flow-wt-chip" id="flowWtChip" hidden></span>
        <span class="swarm-ball-chip" id="swarmBallChip" hidden></span>
      </div>
      <div class="flow-header-actions">
      <button id="showCockpit" type="button">← Back to dashboard</button>
        <div class="tm-seg" id="tmTfSeg" role="tablist" aria-label="Time scale">
          <button type="button" class="tm-seg-btn is-active" role="tab" aria-selected="true" data-tf="live">Live</button>
          <button type="button" class="tm-seg-btn" role="tab" aria-selected="false" data-tf="1h">Hourly</button>
        </div>
        <button type="button" class="btn" id="swarmPostStatsBtn" title="Post the current snapshot to chat">Post /stats</button>
        <button type="button" class="btn btn-icon" id="orchQueueRefreshBtn" title="Refresh status" aria-label="Refresh status">↻</button>
        <button type="button" class="btn" id="flowFocusChatBtn" title="Return to the chat sidebar">Back to chat</button>
      </div>
    </header>

    <div class="orch-queue-banner" id="orchQueueBanner" hidden></div>
    <div class="tm-banner" id="flowDecisionBanner" hidden></div>

    <div class="flow-empty" id="flowEmpty">
      <div class="flow-empty-title">No runs yet</div>
      <div class="flow-empty-desc">Run a task in chat to see topology, processes, processing time, tokens, Git activity and estimated network I/O.</div>
    </div>

    <main class="swarm-body" id="swarmBody" hidden>
      <!-- Tab 1: Topology -->
      <section class="tm-panel" id="panelTopo" data-nav-panel="topo">
        <div class="swarm-flow-board" id="swarmFlowBoard" hidden aria-label="Execution flow topology"></div>
        <div id="tmLoopCardsWrap"></div>
      </section>

      <!-- Tab 2: Processes -->
      <section class="tm-panel" id="panelProc" data-nav-panel="proc" hidden>
        <div class="tm-card">
          <div class="swarm-table-toolbar" id="swarmTableToolbar" hidden>
            <span class="swarm-table-caption-wrap">
              <span class="swarm-table-caption">Tasks</span>
              <span class="swarm-scroll-hint" id="swarmTableScrollHint" hidden>← Scroll horizontally →</span>
            </span>
            <input type="search" class="tm-search" id="tmProcSearch" placeholder="Search tasks or processes…" aria-label="Search tasks">
            <div class="tm-seg" id="swarmGroupSeg" role="tablist" aria-label="Group tasks">
              <button type="button" class="swarm-seg-btn is-active" role="tab" aria-selected="true" data-swarm-group="task">By task</button>
              <button type="button" class="swarm-seg-btn" role="tab" aria-selected="false" data-swarm-group="chronological">Timeline</button>
              <button type="button" class="swarm-seg-btn" role="tab" aria-selected="false" data-swarm-group="process">By process</button>
            </div>
          </div>
          <div class="swarm-table-shell" id="swarmTableShell">
            <div class="swarm-table-wrap" id="swarmTableWrap" hidden></div>
          </div>
          <div class="tm-legend-note">
            <span>Legend <strong class="tm-c-err">Red = failure, halt or intervention</strong> · <strong class="tm-c-warn">Yellow = warning or optimization opportunity</strong> · <strong class="tm-c-purple">Purple intensity = resource use</strong></span>
            <span>Network I/O estimate includes uncached input and output at ~3.5 bytes/token, plus source attachment sizes.</span>
          </div>
        </div>
      </section>

      <!-- Tab 3: Performance -->
      <section class="tm-panel" id="panelPerf" data-nav-panel="perf" hidden>
        <div class="tm-perf-layout">
          <div class="tm-res-list" id="tmResList" role="tablist" aria-label="Select resource"></div>
          <div class="tm-card" id="tmPerfPane"></div>
        </div>
        <div class="swarm-sub-section" id="swarmSubStageSection" hidden>
          <div class="swarm-log-toolbar">
            <button type="button" class="swarm-log-toggle" id="swarmSubStageToggleBtn" aria-expanded="false" aria-controls="swarmSubStageWrap">
              <span id="swarmSubStageToggleIcon" aria-hidden="true">▸</span>
              <span>Bottlenecks</span>
              <span class="swarm-log-count" id="swarmSubStageCount"></span>
            </button>
          </div>
          <div class="swarm-sub-wrap" id="swarmSubStageWrap" hidden></div>
        </div>
      </section>

      <!-- Tab 4: Roles -->
      <section class="tm-panel" id="panelRoles" data-nav-panel="roles" hidden>
        <div class="tm-card" id="tmRolesWrap"></div>
      </section>

      <!-- Tab 5: History -->
      <section class="tm-panel" id="panelHist" data-nav-panel="hist" hidden>
        <div class="tm-card" id="tmHistWrap"></div>
      </section>

      <!-- Tab 6: Details -->
      <section class="tm-panel" id="panelDetails" data-nav-panel="details" hidden>
        <div class="swarm-log-section" id="swarmLogSection" hidden>
          <div class="swarm-log-toolbar">
            <button type="button" class="swarm-log-toggle" id="swarmLogToggleBtn" aria-expanded="false" aria-controls="swarmLogWrap">
              <span id="swarmLogToggleIcon" aria-hidden="true">▸</span>
              <span>Decisions and run logs</span>
              <span class="swarm-log-count" id="swarmLogCount"></span>
            </button>
            <div class="tm-seg" id="swarmLogFilterSeg" role="tablist" aria-label="Filter logs">
              <button type="button" class="swarm-seg-btn is-active" role="tab" aria-selected="true" data-swarm-log-filter="decision">Decisions</button>
              <button type="button" class="swarm-seg-btn" role="tab" aria-selected="false" data-swarm-log-filter="log">Run log</button>
              <button type="button" class="swarm-seg-btn" role="tab" aria-selected="false" data-swarm-log-filter="all">All</button>
            </div>
          </div>
          <div class="swarm-log-wrap is-compact" id="swarmLogWrap" hidden></div>
        </div>
      </section>

      <!-- Shared inline comment composer -->
      <div class="flow-comment-box" id="flowCommentBox" hidden role="region" aria-label="Task comment">
        <div class="flow-comment-head">
          <span class="flow-comment-tag" id="flowCommentTag">Comment</span>
          <button type="button" class="btn btn-icon" id="flowCommentCloseBtn" aria-label="Close">×</button>
        </div>
        <div class="flow-comment-quote" id="flowCommentQuote" hidden></div>
        <textarea class="flow-comment-input" id="flowCommentInput" rows="2" placeholder="Send a question or feedback about this task to chat…"></textarea>
        <div class="flow-comment-actions">
          <span class="flow-comment-hint">Enter to send · Shift+Enter for a new line · Esc to close</span>
          <button type="button" class="btn btn-primary" id="flowCommentSendBtn">Send</button>
        </div>
      </div>
    </main>
  </div>
</div>

<script nonce="${nonce}">
(function(){
  const vscode = acquireVsCodeApi();
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s == null ? '' : s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
  const BYTES_PER_TOK = 3.5;
  const BASE64_OVERHEAD = 1.3333;
  const STAGE_LABELS = ['Plan','Code','Test','Review','Merge','Done'];
  const ACTOR_META = {
    O: { name: 'Orchestrator', short: 'O: Orchestrator', desc: 'Plans work, triages issues and makes automated rulings.', color: 'var(--tm-warn)', cls: 'is-warn' },
    H: { name: 'Human decision', short: 'H: Human', desc: 'Handles approvals after repeated failures or deadlocks.', color: 'var(--tm-err)', cls: 'is-error' },
    R: { name: 'Inspector', short: 'R: Research', desc: 'Investigates causes and structure with read-only access.', color: 'var(--tm-blue)', cls: 'is-active' },
    A: { name: 'Surgeon', short: 'A: Implement', desc: 'Updates code and tests in a dedicated worktree.', color: 'var(--tm-link)', cls: 'is-active' },
    M: { name: 'Unit tests', short: 'M: Unit tests', desc: 'Builds, checks types, runs unit tests and merges without LLM charges.', color: 'var(--tm-green)', cls: 'is-ok' },
    T: { name: 'Integration tests', short: 'T: Integration', desc: 'Runs integration and end-to-end tests in a staging worktree.', color: 'var(--tm-green)', cls: 'is-ok' },
    Q: { name: 'Evaluator', short: 'Q: Review', desc: 'Performs an independent blind review with isolated context.', color: 'var(--tm-purple)', cls: 'is-purple' },
    S: { name: 'Staging and promotion', short: 'S: Integration review', desc: 'Verifies approved work orders together and promotes them to the session worktree.', color: 'var(--tm-orange)', cls: 'is-warn' }
  };
  const ORCH_STAGE_META = {
    DESIGN_QUEUED: { label: 'Design queued', cls: 'is-queued', group: 'queued' },
    DESIGNING: { label: 'Designing', cls: 'is-active', group: 'active' },
    AWAITING_DESIGN_APPROVAL: { label: 'Design approval', cls: 'is-waiting', group: 'waiting' },
    IMPL_QUEUED: { label: 'Implementation queued', cls: 'is-queued', group: 'queued' },
    IMPLEMENTING: { label: 'Implementing', cls: 'is-active', group: 'active' },
    POST_VERIFY: { label: 'Finishing verification', cls: 'is-active', group: 'active' },
    REVIEW_QUEUED: { label: 'Review queued', cls: 'is-queued', group: 'queued' },
    REVIEWING: { label: 'Reviewing', cls: 'is-active', group: 'active' },
    VERIFY_FAILED: { label: 'Verification failed', cls: 'is-error', group: 'error' },
    BLOCKED: { label: 'Stopped', cls: 'is-error', group: 'error' },
    MERGE_QUEUED: { label: 'Integration queued', cls: 'is-queued', group: 'queued' },
    INTEGRATION_HELD: { label: 'Merge held · Uncommitted changes', cls: 'is-waiting', group: 'waiting' },
    DEPENDENCY_WAIT: { label: 'Waiting for dependencies', cls: 'is-queued', group: 'queued' },
    AWAITING_HUMAN_APPROVAL: { label: 'Awaiting decision', cls: 'is-waiting', group: 'waiting' },
    AWAITING_MERGE_APPROVAL: { label: 'Merge approval', cls: 'is-waiting', group: 'waiting' },
    MERGING: { label: 'Merging', cls: 'is-active', group: 'active' },
    STAGED: { label: 'Staged', cls: 'is-waiting', group: 'waiting' },
    MERGED: { label: 'Completed', cls: 'is-done', group: 'done' },
    CANCELLED: { label: 'Cancelled', cls: 'is-queued', group: 'cancelled' },
    DISCARDED: { label: 'Cancelled', cls: 'is-queued', group: 'cancelled' }
  };

  ${chatDecisionScopeScript}
  ${queueWaitScript}
  function getOrchStageMeta(stage){
    return ORCH_STAGE_META[stage] || { label: String(stage || 'Waiting'), cls: 'is-queued', group: 'queued' };
  }
  function fmtDur(ms){
    const safe = Math.max(0, Math.round(Number(ms) || 0));
    if (safe < 1000) return safe + 'ms';
    const sec = safe / 1000;
    if (sec < 60) return sec.toFixed(1) + 's';
    const totalSec = Math.round(sec);
    const m = Math.floor(totalSec / 60);
    const s = totalSec % 60;
    if (m < 60) return m + 'm ' + String(s).padStart(2, '0') + 's';
    return Math.floor(m / 60) + 'h' + String(m % 60).padStart(2, '0') + 'm';
  }
  function fmtTok(count){
    const v = Math.max(0, Math.trunc(Number(count) || 0));
    if (v >= 1000000) return (v / 1000000).toFixed(2) + 'M';
    if (v >= 1000) return (v / 1000).toFixed(1) + 'k';
    return String(v);
  }
  function fmtCost(jpy){
    const v = Number(jpy);
    const safe = Number.isFinite(v) && v > 0 ? Math.round(v * 100) / 100 : 0;
    return '¥' + safe.toFixed(1);
  }
  function fmtBytesApprox(b){
    const v = Math.max(0, Number(b) || 0);
    if (v >= 1000000) return '~ ' + (v / 1000000).toFixed(1) + ' MB';
    if (v >= 1000) return '~ ' + Math.round(v / 1000) + ' KB';
    return Math.round(v) + ' B';
  }
  function fmtBytesExact(b){
    const v = Math.max(0, Number(b) || 0);
    if (v >= 1000000) return (v / 1000000).toFixed(2) + ' MB';
    if (v >= 1000) return Math.round(v / 1000) + ' KB';
    return Math.round(v) + ' B';
  }
  function fmtClock(iso){
    if (!iso || typeof iso !== 'string') return '';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0') + ':' + String(d.getSeconds()).padStart(2, '0');
  }
  function loadLevel(val, maxVal){
    const num = Math.max(0, Number(val) || 0);
    const mx = Math.max(1, Number(maxVal) || 1);
    if (num <= 0) return 0;
    const r = num / mx;
    if (r >= 0.8) return 5;
    if (r >= 0.6) return 4;
    if (r >= 0.4) return 3;
    if (r >= 0.2) return 2;
    return 1;
  }
  function cachePct(inp, cac){
    const tot = (Number(inp) || 0) + (Number(cac) || 0);
    return tot > 0 ? Math.round(((Number(cac) || 0) / tot) * 1000) / 10 : 0;
  }
  function pillWidth(text, minW){
    let est = 0;
    const s = String(text || '');
    for (let i = 0; i < s.length; i += 1) est += s.charCodeAt(i) > 127 ? 12.2 : 7.4;
    return Math.max(minW || 62, Math.round(est + 18));
  }
  function parseHourKeyMs(hk){
    if (!hk || typeof hk !== 'string') return NaN;
    const parts = hk.split(/[\\s:-]/);
    if (parts.length < 4) return NaN;
    const d = new Date(2026, Number(parts[0]) - 1, Number(parts[1]), Number(parts[2]), Number(parts[3]) || 0);
    return d.getTime();
  }
  function isGapAfterHour(buckets, idx){
    if (idx >= buckets.length - 1) return false;
    const a = parseHourKeyMs(buckets[idx] && buckets[idx].hourKey);
    const b = parseHourKeyMs(buckets[idx + 1] && buckets[idx + 1].hourKey);
    return Number.isFinite(a) && Number.isFinite(b) && (b - a) > 5400000;
  }
  function syncSpinnerPhase(root){
    if (!root || typeof root.getAnimations !== 'function') return;
    try {
      const anims = root.getAnimations({ subtree: true });
      for (let i = 0; i < anims.length; i += 1) {
        if (anims[i] && anims[i].animationName === 'crucibleSpin') anims[i].startTime = 0;
      }
    } catch { /* ignore */ }
  }
  function qAll(root, sel){
    if (!root || typeof root.querySelectorAll !== 'function') return [];
    return root.querySelectorAll(sel) || [];
  }

  let flowState = {
    activeId: null,
    sessionTitle: '',
    running: false,
    worktree: null,
    orchestratorQueue: null,
    latestAssistantMsgId: ''
  };
  let activeNav = 'topo';
  let navExpanded = false;
  let tfMode = 'live';            // live | 1h
  let topoMode = 'now';           // now | causal | stall | cost
  let topoScope = '__all__';
  let selectedTopoNode = '';
  let selectedTopoEdge = '';
  let perfRes = 'proctime';       // proctime | tokens | git | netio
  let ptMode = 'tiles';           // tiles | timeline
  let tileYAxis = 'shared';       // shared | auto
  let tokSort = 'tokens';         // tokens | uncached | cost | rework
  let selectedHourKey = '';
  let userPinnedHour = false;
  let selectedTileId = '';
  let procSearch = '';
  let swarmTableGroupMode = 'task';
  let swarmLogFilter = 'decision';
  let swarmLogExpanded = false;
  let swarmSubStageExpanded = false;
  let lastFlowBoardHtml = '';
  let activeCommentAnchor = null;

  function resolveScopedContext(){
    const q = flowState.orchestratorQueue;
    const activeId = typeof flowState.activeId === 'string' ? flowState.activeId : '';
    const allItems = q && Array.isArray(q.items) ? q.items : [];
    const items = allItems.filter((it) => {
      if (!it || typeof it !== 'object') return false;
      const src = typeof it.sourceChatId === 'string' ? it.sourceChatId.trim() : '';
      return activeId ? (src || (it.slug?.startsWith('chat-') ? it.slug.slice(5) : '')) === activeId : !src;
    });
    const rawTelemetry = q && q.telemetry && typeof q.telemetry === 'object' ? q.telemetry : null;
    const telemetry = rawTelemetry && typeof rawTelemetry.chatSessionId === 'string' && rawTelemetry.chatSessionId && activeId && rawTelemetry.chatSessionId !== activeId
      ? null
      : rawTelemetry;
    const allPending = q && Array.isArray(q.pendingHumanDecisions) ? q.pendingHumanDecisions : [];
    const pendingHreqs = allPending.filter(h => decisionChats(h, allItems).includes(activeId));
    const lastError = q && q.lastError ? String(q.lastError) : '';
    const queueEnabled = q ? q.enabled !== false : true;
    const holders = telemetry && Array.isArray(telemetry.activeBallHolders) ? telemetry.activeBallHolders : [];
    const tasks = telemetry && Array.isArray(telemetry.taskSummaries) ? telemetry.taskSummaries : [];
    // CLI telemetry categories are protocol values. Localize copies for search, grouping and display.
    const categories = new Map([
      ['環境構築', 'Setup'], ['調査', 'Research'], ['実装', 'Implement'],
      ['調査・実装', 'Research & development'], ['コードテスト', 'Code tests'],
      ['レビュー単体', 'Unit review'], ['レビュー全体', 'Full review'], ['統合', 'Integration'],
    ]);
    const procs = telemetry && Array.isArray(telemetry.processSummaries)
      ? telemetry.processSummaries.map(p => p && categories.has(p.category) ? { ...p, category: categories.get(p.category) } : p)
      : [];
    const stageSummary = telemetry && Array.isArray(telemetry.stageSummary) ? telemetry.stageSummary : [];
    // Only translate the generated telemetry labels. Never alter a decision summary or event details.
    const messageLabels = new Map([
      ['エスカレーション', 'Escalation'], ['品質アラート', 'Quality alert'],
      ['人間判断リクエスト', 'Decision request'], ['人間判断', 'Human decision'],
      ['レビュー指摘', 'Review feedback'], ['品質判定', 'Quality verdict'],
      ['統合結果', 'Integration result'], ['レビュー提出', 'Review submitted'],
      ['評価ベースライン', 'Evaluation baseline'],
    ]);
    const events = telemetry && Array.isArray(telemetry.timelineEvents)
      ? telemetry.timelineEvents.map(event => {
          if (!event || typeof event.title !== 'string') return event;
          const id = String(event.id || '');
          const title = event.title;
          if (id.startsWith('msg:')) return { ...event, title: messageLabels.get(title) || title };
          if (id.startsWith('ruling:')) return { ...event, title: title.replace(/^[[]人間裁定]/, '[Human ruling]').replace(/^[[]O裁定]/, '[O ruling]') };
          if (id.startsWith('span:')) {
            const split = title.indexOf(' (');
            const category = split > 0 && categories.get(title.slice(0, split));
            if (category) return { ...event, title: category + title.slice(split) };
          }
          return event;
        })
      : [];
    const totals = telemetry && telemetry.totals && typeof telemetry.totals === 'object' ? telemetry.totals : null;
    const hourly = telemetry && Array.isArray(telemetry.hourlyBuckets)
      ? telemetry.hourlyBuckets.map(bucket => typeof bucket?.label === 'string' && bucket.label.endsWith('時')
          ? { ...bucket, label: bucket.label.slice(0, -1) + ':00' } : bucket)
      : [];
    const attachments = telemetry && Array.isArray(telemetry.attachments) ? telemetry.attachments : [];
    const batches = telemetry && Array.isArray(telemetry.batches) ? telemetry.batches : [];
    const actorSummaries = deriveActorSummaries(telemetry, stageSummary);
    return {
      q, activeId, items, telemetry, pendingHreqs, lastError, queueEnabled,
      holders, tasks, procs, stageSummary, events, totals, hourly, attachments, batches, actorSummaries
    };
  }

  function deriveActorSummaries(telemetry, stageSummary){
    if (telemetry && Array.isArray(telemetry.actorSummaries) && telemetry.actorSummaries.length > 0) {
      return telemetry.actorSummaries;
    }
    const map = new Map();
    for (let i = 0; i < stageSummary.length; i += 1) {
      const s = stageSummary[i];
      if (!s || !s.actor) continue;
      let cur = map.get(s.actor);
      if (!cur) {
        cur = { actor: s.actor, count: 0, failedCount: 0, totalDurationMs: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0, totalTokens: 0, costJpy: 0 };
        map.set(s.actor, cur);
      }
      cur.count += Number(s.count) || 0;
      cur.failedCount += Number(s.failedCount) || 0;
      cur.totalDurationMs += Number(s.totalDurationMs) || 0;
      cur.inputTokens += Number(s.inputTokens) || 0;
      cur.cachedTokens += Number(s.cachedTokens) || 0;
      cur.outputTokens += Number(s.outputTokens) || 0;
      cur.totalTokens += Number(s.totalTokens) || 0;
      cur.costJpy += Number(s.costJpy) || 0;
    }
    return [...map.values()].sort((a, b) => b.totalDurationMs - a.totalDurationMs);
  }

  function stageToPipelineIdx(actor, stage, itemStage){
    const s = String(stage || '');
    const st = String(itemStage || '');
    const a = String(actor || '');
    if (st === 'MERGED') return 5;
    if (s === 'verify_integration' || s === 'e2e' || s === 'review_product' || s === 'merge' || st === 'STAGED' || st === 'MERGING' || st === 'AWAITING_MERGE_APPROVAL') return 4;
    if (s === 'review_diff' || s.indexOf('review_blackbox') === 0 || s === 'review_audit' || (a === 'Q' && s !== 'review_product') || st === 'REVIEWING' || st === 'REVIEW_QUEUED') return 3;
    if (s === 'verify_unit' || st === 'VERIFY_FAILED') return 2;
    if (s === 'run' || s === 'run_fix' || s === 'run_review_fix' || s.indexOf('implement') === 0 || a === 'A' || st === 'IMPLEMENTING' || st === 'IMPL_QUEUED') return 1;
    if (s === 'scout' || s === 'coord_inspect' || s.indexOf('investigate') === 0 || a === 'R' || st === 'DESIGNING' || st === 'DESIGN_QUEUED' || st === 'AWAITING_DESIGN_APPROVAL') return 0;
    return -1;
  }

  function computeTileStageVec(item, task, live, disp){
    const vec = ['idle','idle','idle','idle','idle','idle'];
    if (item?.stage === 'POST_VERIFY' && !live?.matchingHolders.length) return vec.fill('done', 0, 3);
    if (live && live.isLive) {
      let bestIdx = -1;
      for (let i = 0; i < live.matchingHolders.length; i += 1) {
        const h = live.matchingHolders[i];
        const idx = stageToPipelineIdx(h && h.actor, h && h.stage, '');
        if (idx > bestIdx) bestIdx = idx;
      }
      if (bestIdx < 0) bestIdx = stageToPipelineIdx(task && task.currentActor, task && task.currentStage, item && item.stage);
      if (bestIdx < 0) bestIdx = 1;
      for (let i = 0; i < Math.min(bestIdx, 5); i += 1) vec[i] = 'done';
      vec[Math.min(bestIdx, 5)] = 'active';
      return vec;
    }
    if (disp.group === 'done') {
      for (let i = 0; i < 6; i += 1) vec[i] = 'done';
      return vec;
    }
    if (disp.group === 'waiting') {
      const st = item ? String(item.stage || '') : '';
      if (st === 'AWAITING_DESIGN_APPROVAL') { vec[0] = 'wait'; return vec; }
      for (let i = 0; i < 4; i += 1) vec[i] = 'done';
      vec[4] = 'wait';
      return vec;
    }
    if (disp.group === 'error') {
      let failIdx = stageToPipelineIdx(task && task.currentActor, task && task.currentStage, item && item.stage);
      if (failIdx < 0 || failIdx > 4) failIdx = 2;
      for (let i = 0; i < failIdx; i += 1) vec[i] = 'done';
      vec[failIdx] = 'fail';
      return vec;
    }
    if (disp.group === 'cancelled') { vec[0] = 'halt'; return vec; }
    return vec;
  }

  function getLiveInfoForSlug(slug, item, holders){
    const matchingHolders = holders.filter((h) => h && h.workOrderId === slug);
    const isLive = matchingHolders.length > 0 || Boolean(item && isOrchExecuting(item, flowState.orchestratorQueue));
    let activeLabel = '';
    if (matchingHolders.some((h) => h.stage === 'review_product')) activeLabel = 'Integration review';
    else if (matchingHolders.some((h) => h.actor === 'Q')) activeLabel = 'Unit review';
    else if (matchingHolders.some((h) => h.stage === 'verify_integration' || h.stage === 'e2e')) activeLabel = 'Integration tests';
    else if (matchingHolders.some((h) => h.actor === 'M' && h.stage !== 'merge')) activeLabel = 'Unit tests';
    else if (matchingHolders.some((h) => h.actor === 'A')) activeLabel = 'Implementing';
    else if (matchingHolders.some((h) => h.actor === 'R')) activeLabel = 'Researching';
    else if (matchingHolders.some((h) => h.stage === 'merge')) activeLabel = 'Merging';
    else if (isLive) {
      const m = getOrchStageMeta(item && item.stage);
      activeLabel = m.group === 'active' ? m.label : 'Running';
    }
    return { isLive, activeLabel, matchingHolders };
  }

  function computeLiveBallMap(ctx, scopeSlug){
    const isAll = scopeSlug === '__all__';
    const liveNodeMap = new Map();
    const liveEdgeKeys = new Set();
    const addNode = (nid, label, holder) => {
      let entry = liveNodeMap.get(nid);
      if (!entry) { entry = { label, holders: [] }; liveNodeMap.set(nid, entry); }
      if (holder) entry.holders.push(holder);
    };
    const hSet = isAll ? ctx.holders : ctx.holders.filter((h) => h && h.workOrderId === scopeSlug);
    for (let i = 0; i < hSet.length; i += 1) {
      const h = hSet[i];
      if (!h) continue;
      const st = String(h.stage || '');
      const act = String(h.actor || '');
      if (st === 'verify_integration' || st === 'e2e') {
        addNode('T', 'Integration tests', h); liveEdgeKeys.add('Q-T');
      } else if (st === 'review_product') {
        addNode('S', 'Integration review', h); liveEdgeKeys.add('T-S');
      } else if (st === 'merge') {
        addNode('S', 'Merging', h); liveEdgeKeys.add('T-S');
      } else if (act === 'Q') {
        addNode('Q', 'Unit review', h); liveEdgeKeys.add('M-Q');
      } else if (act === 'M') {
        addNode('M', 'Unit tests', h); liveEdgeKeys.add('A-M');
      } else if (act === 'A') {
        addNode('A', 'Implementing', h);
        if (st === 'run_fix') liveEdgeKeys.add('M-A');
        else if (st === 'run_review_fix') liveEdgeKeys.add('Q-A');
        else liveEdgeKeys.add('O-A');
      } else if (act === 'R') {
        addNode('R', 'Researching', h); liveEdgeKeys.add('O-R');
      } else {
        addNode('O', 'Deciding', h);
      }
    }
    if (liveNodeMap.size === 0) {
      const liveItems = ctx.items.filter((it) => {
        if (!it || !isOrchExecuting(it, ctx.q)) return false;
        return isAll || it.slug === scopeSlug;
      });
      for (let i = 0; i < liveItems.length; i += 1) {
        const st = String(liveItems[i].stage || '');
        if (st === 'REVIEWING') { addNode('Q', 'Unit review', null); liveEdgeKeys.add('M-Q'); }
        else if (st === 'MERGING') { addNode('S', 'Merging', null); liveEdgeKeys.add('T-S'); }
        else if (st === 'DESIGNING') { addNode('R', 'Researching', null); liveEdgeKeys.add('O-R'); }
        else { addNode('A', 'Implementing', null); liveEdgeKeys.add('O-A'); }
      }
    }
    return { liveNodeMap, liveEdgeKeys };
  }

  function deriveGlobalStatus(ctx){
    const liveItems = ctx.items.filter(it => getLiveInfoForSlug(it.slug, it, ctx.holders).isLive);
    const liveSlugs = new Set([...liveItems.map(it => it.slug), ...ctx.holders.map(h => h.workOrderId)].filter(Boolean));
    const hasLive = ctx.holders.length > 0 || liveItems.length > 0;
    const haltedItem = ctx.items.find((it) => {
      const st = String(it && it.stage || '');
      if (st !== 'VERIFY_FAILED' && st !== 'BLOCKED') return false;
      return !getLiveInfoForSlug(String(it.slug || ''), it, ctx.holders).isLive;
    });
    const pendingH = ctx.pendingHreqs[0] || null;
    const activeBatch = flowState.worktree && flowState.worktree.activeBatch ? flowState.worktree.activeBatch : null;
    const failedBatch = ctx.batches.find((b) => b && b.status === 'FAILED') || (activeBatch && activeBatch.status === 'FAILED' ? activeBatch : null);
    const awaitingApproval = ctx.items.find((it) => it && (it.stage === 'AWAITING_DESIGN_APPROVAL' || it.stage === 'AWAITING_MERGE_APPROVAL'));

    const liveCount = liveSlugs.size ? 'Active tasks ' + liveSlugs.size + '' : 'Running';
    const liveNote = hasLive ? liveCount + ' · ' : '';
    if (pendingH) {
      return {
        kind: 'error',
        holder: 'H',
        title: 'Action required ' + ctx.pendingHreqs.length + '',
        target: pendingH.workOrderId || '',
        reason: pendingH.summary || pendingH.reason || 'Awaiting human decision',
        sub: liveNote + (failedBatch ? 'Integration failed · ' : '') + 'Merge to main on hold',
        actionSlug: haltedItem ? haltedItem.slug : (pendingH.workOrderId || ''),
        canApprove: Boolean(awaitingApproval)
      };
    }
    if (haltedItem || ctx.lastError || failedBatch) {
      const slug = haltedItem ? String(haltedItem.slug || '') : (failedBatch ? String(failedBatch.batchId || '') : '');
      const reason = haltedItem
        ? (haltedItem.blockedReason || getOrchStageMeta(haltedItem.stage).label)
        : (ctx.lastError || (failedBatch && failedBatch.failureReason) || 'Integration verification failed');
      return {
        kind: 'error',
        holder: haltedItem ? 'H' : 'S',
        title: haltedItem ? 'Review needed (blocked)' : 'Integration error',
        target: slug,
        reason,
        sub: liveNote + 'Merge to main on hold',
        actionSlug: haltedItem ? String(haltedItem.slug || '') : '',
        canApprove: Boolean(awaitingApproval)
      };
    }
    const waits = ctx.items.filter(it => getOrchStageMeta(it.stage).group === 'queued' &&
      !liveSlugs.has(it.slug)).map(it => queueWait(it, ctx.q));
    if (hasLive) {
      const firstH = ctx.holders[0];
      const liveItem = liveItems[0];
      const target = firstH ? String(firstH.workOrderId || '') : (liveItem ? String(liveItem.slug || '') : '');
      const info = getLiveInfoForSlug(target, liveItem, ctx.holders);
      return {
        kind: 'active',
        holder: firstH ? String(firstH.actor || 'O') : 'O',
        title: 'Running (' + (info.activeLabel || 'Active') + ')',
        target,
        reason: firstH && firstH.detailSummary ? String(firstH.detailSummary) : 'Running automatically',
        sub: liveCount + (waits.length ? ' · ' + queueWaitSummary(waits) : ''),
        actionSlug: '',
        canApprove: false
      };
    }
    if (awaitingApproval) {
      return {
        kind: 'warn',
        holder: 'H',
        title: 'Awaiting approval',
        target: String(awaitingApproval.slug || ''),
        reason: getOrchStageMeta(awaitingApproval.stage).label,
        sub: 'Approve to proceed to the next stage.',
        actionSlug: String(awaitingApproval.slug || ''),
        canApprove: true
      };
    }
    const held = ctx.items.find(it => getOrchStageMeta(it.stage).group === 'waiting');
    if (held || waits.length) {
      return {
        kind: 'warn',
        holder: 'O',
        title: held ? getOrchStageMeta(held.stage).label : 'Waiting ' + waits.length + '',
        target: held?.slug || '',
        reason: queueWaitSummary(waits),
        sub: 'See the execution flow for each waiting task.',
        actionSlug: '',
        canApprove: false
      };
    }
    return {
      kind: 'ok',
      holder: 'S',
      title: 'Complete / Ready to merge to main ✓',
      target: flowState.worktree && flowState.worktree.slug ? String(flowState.worktree.slug) : '',
      reason: ctx.items.length > 0 ? ('All  ' + ctx.items.length + ' passed') : 'Waiting',
      sub: 'No blockers',
      actionSlug: '',
      canApprove: false
    };
  }

  function computeLoopCounts(ctx, scopeSlug){
    const scopedProcs = scopeSlug === '__all__' ? ctx.procs : ctx.procs.filter((p) => p && p.workOrderId === scopeSlug);
    const scopedEvents = scopeSlug === '__all__' ? ctx.events : ctx.events.filter((ev) => ev && ev.workOrderId === scopeSlug);
    let inspectCount = 0, implCount = 0, fixCount = 0, unitPass = 0, unitFail = 0, reviewPass = 0, reviewFail = 0, mergeCount = 0, integTestPass = 0, integTestFail = 0, integRevPass = 0, integRevFail = 0;
    if (scopeSlug === '__all__' && Array.isArray(ctx.stageSummary) && ctx.stageSummary.length > 0) {
      for (let i = 0; i < ctx.stageSummary.length; i += 1) {
        const s = ctx.stageSummary[i];
        if (!s) continue;
        const st = String(s.stage || '');
        const cnt = Number(s.count) || 0;
        const pass = Number(s.passedCount) || 0;
        const fail = Number(s.failedCount) || 0;
        if (st === 'coord_inspect' || st === 'scout') inspectCount += cnt;
        else if (st === 'run') implCount += cnt;
        else if (st === 'run_fix' || st === 'run_review_fix') fixCount += cnt;
        else if (st === 'verify_unit') { unitPass += pass; unitFail += fail; }
        else if (st === 'review_diff') { reviewPass += pass; reviewFail += fail; }
        else if (st === 'verify_integration' || st === 'e2e') { integTestPass += pass; integTestFail += fail; }
        else if (st === 'review_product') { integRevPass += pass; integRevFail += fail; }
        else if (st === 'merge') mergeCount += cnt;
      }
    } else {
      for (let i = 0; i < scopedProcs.length; i += 1) {
        const p = scopedProcs[i];
        if (!p) continue;
        const cnt = Number(p.count) || 0;
        const fail = p.status === 'FAILED' || p.status === 'HALTED';
        if (p.category === 'Research') inspectCount += cnt;
        else if (p.category === 'Implement' || p.category === 'Research & development') { implCount += cnt; if (cnt > 1) fixCount += cnt - 1; }
        else if (p.category === 'Code tests') { if (fail) unitFail += cnt; else unitPass += cnt; }
        else if (p.category === 'Unit review') { if (fail) reviewFail += cnt; else reviewPass += cnt; }
        else if (p.category === 'Full review') { if (fail) integRevFail += cnt; else integRevPass += cnt; }
        else if (p.category === 'Integration') mergeCount += cnt;
      }
    }
    let triageCount = 0, humanReqCount = 0;
    for (let i = 0; i < scopedEvents.length; i += 1) {
      const ev = scopedEvents[i];
      if (!ev) continue;
      if (ev.actor === 'O' && ev.category === 'decision') triageCount += 1;
      if (ev.kind === 'human_decision_request') humanReqCount += 1;
    }
    const g = ctx.telemetry && ctx.telemetry.governance ? ctx.telemetry.governance : null;
    if (scopeSlug === '__all__' && g) {
      if (g.inspectCount > inspectCount) inspectCount = g.inspectCount;
      if (g.decisionCount > triageCount) triageCount = g.decisionCount;
      if (g.humanDecisionRequestCount > humanReqCount) humanReqCount = g.humanDecisionRequestCount;
    }
    const failedBatches = (scopeSlug === '__all__' && Array.isArray(ctx.batches))
      ? ctx.batches.filter((b) => b && b.status === 'FAILED').length
      : 0;
    const integPass = integTestPass + integRevPass;
    const integFail = Math.max(integTestFail + integRevFail, failedBatches);
    const ix = scopeSlug === '__all__'
      ? Object.values(ctx.telemetry && ctx.telemetry.taskInteractions || {})
      : (ctx.telemetry && ctx.telemetry.taskInteractions && ctx.telemetry.taskInteractions[scopeSlug] ? [ctx.telemetry.taskInteractions[scopeSlug]] : []);
    let reworkTotal = 0;
    for (let i = 0; i < ix.length; i += 1) reworkTotal += Number(ix[i] && ix[i].reworkCount) || 0;
    return {
      inspectCount, implCount, fixCount: Math.max(fixCount, reworkTotal),
      unitPass, unitFail, reviewPass, reviewFail,
      mergeCount, integTestPass, integTestFail, integRevPass, integRevFail, failedBatches, integPass, integFail,
      triageCount, humanReqCount, reworkTotal
    };
  }

  function collectFindingsForEdge(edgeKey, ctx, scopeSlug){
    const isAll = scopeSlug === '__all__';
    const evs = isAll ? ctx.events : ctx.events.filter((e) => e && e.workOrderId === scopeSlug);
    const out = [];
    const pushEv = (e) => {
      out.push({
        timestamp: String(e.timestamp || ''),
        actor: String(e.actor || 'O'),
        workOrderId: String(e.workOrderId || ''),
        status: String(e.status || ''),
        severity: String(e.severity || 'info'),
        title: String(e.title || e.kind || ''),
        detail: String(e.detail || '')
      });
    };
    if (edgeKey === 'S-O' || edgeKey === 'T-O') {
      if (isAll) {
        for (let i = 0; i < ctx.batches.length; i += 1) {
          const b = ctx.batches[i];
          if (b && b.status === 'FAILED') {
            out.push({
              timestamp: String(b.updatedAt || b.createdAt || ''),
              actor: edgeKey === 'T-O' ? 'T' : 'S',
              workOrderId: String(b.batchId || ''),
              status: 'FAILED',
              severity: 'error',
              title: 'Batch integration failed (' + (b.stagedSlugs ? b.stagedSlugs.length : 0) + 'WO)',
              detail: String(b.failureReason || 'Integration verification failed')
            });
          }
        }
      }
      for (let i = 0; i < evs.length; i += 1) {
        const e = evs[i];
        if (!e) continue;
        const isErr = e.severity === 'error' || e.severity === 'warn';
        if (edgeKey === 'S-O' && (e.kind === 'review_product' && isErr || e.kind === 'product_quality_alert' || (e.kind === 'integration_outcome' || e.kind === 'merge') && isErr)) pushEv(e);
        else if (edgeKey === 'T-O' && (((e.kind === 'verify_integration' || e.kind === 'e2e') && isErr) || e.kind === 'product_quality_alert')) pushEv(e);
      }
    } else if (edgeKey === 'Q-A') {
      for (let i = 0; i < evs.length; i += 1) {
        const e = evs[i];
        if (!e) continue;
        if (e.kind === 'code_review_feedback' || (e.kind === 'review_result' && e.severity === 'error') || (e.kind === 'review_diff' && e.severity === 'error') || e.kind === 'run_review_fix') pushEv(e);
      }
    } else if (edgeKey === 'M-A') {
      for (let i = 0; i < evs.length; i += 1) {
        const e = evs[i];
        if (!e) continue;
        if ((e.kind === 'verify_unit' && e.severity === 'error') || e.kind === 'run_fix') pushEv(e);
      }
    } else if (edgeKey === 'O-H') {
      if (isAll) {
        for (let i = 0; i < ctx.pendingHreqs.length; i += 1) {
          const h = ctx.pendingHreqs[i];
          if (!h) continue;
          out.push({
            timestamp: String(h.createdAt || ''),
            actor: 'H',
            workOrderId: String(h.workOrderId || ''),
            status: 'PENDING',
            severity: 'error',
            title: 'Awaiting human decision',
            detail: String(h.summary || h.reason || '')
          });
        }
      }
      for (let i = 0; i < evs.length; i += 1) {
        const e = evs[i];
        if (!e) continue;
        if (e.kind === 'human_decision_request' || e.kind === 'human_decision' || e.kind === 'scope_escalation') pushEv(e);
      }
    } else if (edgeKey === 'Q-O') {
      for (let i = 0; i < evs.length; i += 1) {
        const e = evs[i];
        if (e && e.actor === 'O' && e.category === 'decision') pushEv(e);
      }
    } else if (edgeKey === 'O-R' || edgeKey === 'R-A') {
      for (let i = 0; i < evs.length; i += 1) { const e = evs[i]; if (e && (e.kind === 'coord_inspect' || e.kind === 'scout')) pushEv(e); }
    } else if (edgeKey === 'O-A') {
      for (let i = 0; i < evs.length; i += 1) { const e = evs[i]; if (e && (e.kind === 'run' || e.kind === 'run_fix' || e.kind === 'run_review_fix')) pushEv(e); }
    } else if (edgeKey === 'A-M') {
      for (let i = 0; i < evs.length; i += 1) { const e = evs[i]; if (e && e.kind === 'verify_unit') pushEv(e); }
    } else if (edgeKey === 'M-Q') {
      for (let i = 0; i < evs.length; i += 1) { const e = evs[i]; if (e && (e.kind === 'review_diff' || e.kind === 'code_review_feedback' || e.kind === 'review_result')) pushEv(e); }
    } else if (edgeKey === 'Q-T') {
      for (let i = 0; i < evs.length; i += 1) { const e = evs[i]; if (e && (e.kind === 'verify_integration' || e.kind === 'e2e')) pushEv(e); }
    } else if (edgeKey === 'T-S') {
      for (let i = 0; i < evs.length; i += 1) { const e = evs[i]; if (e && (e.kind === 'review_product' || e.kind === 'merge' || e.kind === 'integration_outcome')) pushEv(e); }
    }
    const sevRank = (f) => {
      const hasRichDetail = f.detail && f.detail !== 'FIX' && f.detail !== 'APPROVE' && f.detail.length > 8;
      if (hasRichDetail && (f.severity === 'error' || f.severity === 'warn')) return 0;
      if (f.severity === 'error') return 1;
      if (f.severity === 'warn') return 2;
      return 3;
    };
    out.sort((a, b) => sevRank(a) - sevRank(b) || b.timestamp.localeCompare(a.timestamp));
    return out;
  }

  function renderFindingsListHtml(findings, edgeLabel){
    if (!findings || findings.length === 0) return '<div class="swarm-log-empty">No matching findings or events recorded yet.</div>';
    return '<div class="tm-findings-list">' + findings.slice(0, 30).map((f) => {
      const cls = f.severity === 'error' ? 'is-error' : f.severity === 'warn' ? 'is-warn' : f.status === 'RUNNING' ? 'is-active' : 'is-ok';
      const pillCls = f.severity === 'error' ? 'is-failed' : f.severity === 'warn' ? 'is-blocked' : f.severity === 'success' ? 'is-passed' : '';
      const qTxt = (f.title + (f.detail ? ': ' + f.detail : '')).slice(0, 160);
      return '<div class="tm-finding-item ' + cls + '">' +
        '<div class="tm-finding-head">' +
          '<div class="tm-finding-meta">' +
            (f.timestamp ? '<span class="swarm-log-time">' + esc(fmtClock(f.timestamp)) + '</span>' : '') +
            '<span class="swarm-log-actor">' + esc(f.actor) + '</span>' +
            (f.workOrderId ? '<span class="swarm-log-wo">' + esc(f.workOrderId) + '</span>' : '') +
            (f.status ? '<span class="swarm-status-pill ' + pillCls + '">' + esc(f.status) + '</span>' : '') +
          '</div>' +
          '<button type="button" class="swarm-row-comment-btn" data-finding-comment="1" data-comment-task="' + esc(f.workOrderId) + '" data-comment-label="' + esc(edgeLabel + ': ' + f.title) + '" data-comment-quote="' + esc(qTxt) + '" title="Comment on this finding in chat">💬</button>' +
        '</div>' +
        '<div><strong>' + esc(f.title) + '</strong></div>' +
        (f.detail ? '<div class="tm-finding-detail">' + esc(f.detail) + '</div>' : '') +
      '</div>';
    }).join('') + '</div>';
  }

  function renderTrailHtml(slug, ctx){
    const evs = ctx.events.filter((e) => e && e.workOrderId === slug).slice(-10);
    if (evs.length === 0) return '<span class="tm-c-muted">No history yet</span>';
    return '<div class="tm-trail-row">' + evs.map((e, i) => {
      const cls = e.severity === 'error' ? 'is-error' : e.status === 'RUNNING' ? 'is-active' : e.severity === 'warn' ? 'is-warn' : '';
      const sym = e.status === 'RUNNING' ? '↻' : e.severity === 'error' ? '✕' : e.severity === 'warn' ? '!' : '✓';
      return (i > 0 ? '<span class="tm-c-muted">→</span>' : '') + '<span class="tm-trail-pill ' + cls + '">' + esc((e.actor || 'O') + ':' + (e.kind || '') + sym) + '</span>';
    }).join('') + '</div>';
  }

  function buildTopoSvg(ctx, globalStatus, scopeSlug){
    const L = computeLoopCounts(ctx, scopeSlug);
    const { liveNodeMap, liveEdgeKeys } = computeLiveBallMap(ctx, scopeSlug);
    const pal = ['var(--tm-blue)','var(--tm-link)','var(--tm-purple)','var(--tm-green)','var(--tm-warn)','var(--tm-err)','var(--tm-orange)','var(--tm-muted)'];
    const defs = '<defs>' + pal.map((c, i) => '<marker id="tpa-' + i + '" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 0 1 L 10 5 L 0 9 z" fill="' + c + '"/></marker>').join('') + '</defs>';
    const cx = 420, cy = 224;
    const edges = [
      { key:'O-H', from:'O', to:'H', d:'M 420 172 L 420 73', n:L.humanReqCount, label:'Interventions ×' + L.humanReqCount, lx:420, ly:124, col:'var(--tm-err)', dash:true, alwaysShowIfNonZero:true },
      { key:'O-R', from:'O', to:'R', d:'M 470 204 L 612 146', n:L.inspectCount, label:'R ×' + L.inspectCount, lx:544, ly:166, col:'var(--tm-blue)' },
      { key:'O-A', from:'O', to:'A', d:'M 470 244 L 606 296', n:L.implCount + L.triageCount, label:'Started ×' + (L.implCount + L.triageCount), lx:542, ly:272, col:'var(--tm-link)' },
      { key:'R-A', from:'R', to:'A', d:'M 702 158 C 724 198, 724 242, 702 282', n:L.inspectCount, label:'Research → Code', lx:762, ly:220, col:'var(--tm-blue)' },
      { key:'A-M', from:'A', to:'M', d:'M 626 334 C 588 358, 560 374, 542 384', n:L.unitPass + L.unitFail, label:'Checks ×' + (L.unitPass + L.unitFail), lx:592, ly:356, col:'var(--tm-green)' },
      { key:'M-Q', from:'M', to:'Q', d:'M 394 396 C 344 392, 302 382, 262 368', n:L.reviewPass + L.reviewFail, label:'Reviews ×' + (L.reviewPass + L.reviewFail), lx:330, ly:386, col:'var(--tm-purple)' },
      { key:'Q-T', from:'Q', to:'T', d:'M 134 329 C 108 300, 108 272, 126 248', n:L.integTestPass + L.integTestFail, label:'Integration ×' + (L.integTestPass + L.integTestFail), lx:84, ly:290, col:'var(--tm-green)' },
      { key:'T-S', from:'T', to:'S', d:'M 126 200 C 108 176, 108 148, 134 126', n:L.integRevPass + L.integRevFail + L.failedBatches, label:'Promoted ×' + L.mergeCount, lx:84, ly:160, col:'var(--tm-orange)' },
      { key:'T-O', from:'T', to:'O', d:'M 222 224 L 368 224', n:Math.max(L.integTestFail, L.failedBatches), label:'Int. failed ×' + Math.max(L.integTestFail, L.failedBatches), lx:296, ly:224, col:'var(--tm-err)', dash:true, alwaysShowIfNonZero:true },
      { key:'S-O', from:'S', to:'O', d:'M 264 120 L 372 192', n:Math.max(L.integRevFail, L.failedBatches), label:'FAIL ×' + Math.max(L.integRevFail, L.failedBatches), lx:318, ly:148, col:'var(--tm-err)', dash:true, alwaysShowIfNonZero:true },
      { key:'Q-O', from:'Q', to:'O', d:'M 262 336 L 376 254', n:L.triageCount, label:'O rulings ×' + L.triageCount, lx:318, ly:298, col:'var(--tm-warn)', dash:true },
      { key:'M-A', from:'M', to:'A', d:'M 522 414 C 594 426, 668 398, 694 334', n:L.reworkTotal, label:'Returned ×' + L.reworkTotal, lx:620, ly:414, col:'var(--tm-err)', dash:true, alwaysShowIfNonZero:true },
      { key:'Q-A', from:'Q', to:'A', d:'M 196 379 C 244 470, 650 470, 718 334', n:L.reviewFail, label:'Rejected ×' + L.reviewFail, lx:438, ly:444, col:'var(--tm-purple)', dash:true, alwaysShowIfNonZero:true }
    ];

    const activeNodes = new Set();
    const activeKeys = new Set();
    // Always surface live ball-holders & their incoming edges regardless of mode/errors
    liveNodeMap.forEach((_, nid) => activeNodes.add(nid));
    liveEdgeKeys.forEach((ek) => activeKeys.add(ek));

    if (topoMode === 'now' || topoMode === 'causal') {
      if (globalStatus.kind === 'error') {
        ['S','T','O','A','M','H'].forEach((k) => activeNodes.add(k));
        ['S-O','T-O','O-A','M-A','O-H'].forEach((k) => activeKeys.add(k));
      } else if (liveNodeMap.size > 0) {
        activeNodes.add('O');
      } else {
        ['A','M','Q','T','S'].forEach((k) => activeNodes.add(k));
        ['A-M','M-Q','Q-T','T-S'].forEach((k) => activeKeys.add(k));
      }
    } else if (topoMode === 'stall') {
      ['O','R','A','M','Q','T'].forEach((k) => activeNodes.add(k));
      ['R-A','A-M','M-A','Q-A','T-O'].forEach((k) => activeKeys.add(k));
    } else {
      ['O','R','A','Q'].forEach((k) => activeNodes.add(k));
      ['O-R','O-A','M-Q','Q-A'].forEach((k) => activeKeys.add(k));
    }

    const parts = [
      '<svg class="tm-svg-resp" viewBox="0 0 840 494" role="img" aria-label="Crucible topology">',
      defs,
      '<ellipse cx="420" cy="224" rx="268" ry="156" fill="none" stroke="var(--tm-border)" stroke-width="1.2" stroke-dasharray="6,5" opacity="0.5"/>'
    ];

    const actorByKey = new Map(ctx.actorSummaries.map((a) => [a.actor, a]));
    const costTot = ctx.totals ? Math.max(0.01, Number(ctx.totals.costJpy) || 0.01) : 1;

    const styled = edges.map((e, idx) => {
      const isLiveEdge = liveEdgeKeys.has(e.key);
      const isAct = isLiveEdge || (activeKeys.has(e.key) && (topoMode === 'now' || topoMode === 'causal' || e.n > 0));
      const showPill = isLiveEdge || (isAct && e.n > 0) || (Boolean(e.alwaysShowIfNonZero) && e.n > 0) || (topoMode === 'causal' && globalStatus.kind === 'error' && isAct);
      let label = e.label;
      let col = e.col;
      let sw = isLiveEdge ? 3.5 : isAct ? 2.8 : (e.alwaysShowIfNonZero && e.n > 0 ? 1.8 : 1.1);
      let op = isLiveEdge ? 1 : isAct ? 0.92 : (e.alwaysShowIfNonZero && e.n > 0 ? 0.55 : 0.2);
      if (topoMode === 'cost' && isAct && !isLiveEdge) {
        col = 'var(--tm-purple)';
        const aObj = e.key === 'O-A' ? actorByKey.get('A') : e.key === 'M-Q' ? actorByKey.get('Q') : e.key === 'O-R' ? actorByKey.get('R') : null;
        if (aObj) label = e.to + ' ' + fmtCost(aObj.costJpy);
      }
      if (topoMode === 'causal' && globalStatus.kind === 'error' && isAct && !isLiveEdge) {
        label = e.key === 'S-O' || e.key === 'T-O' ? '① Integration failed' : e.key === 'O-A' ? '② Request fix' : e.key === 'M-A' ? '③ Retry' : e.key === 'O-H' ? '④ Decision' : label;
      }
      const doAnim = isLiveEdge;
      return Object.assign({}, e, { idx, isAct, isLiveEdge, showPill, label, col, sw, op, doAnim });
    });

    styled.sort((a, b) => Number(a.isAct) - Number(b.isAct) || Number(a.isLiveEdge) - Number(b.isLiveEdge));
    for (let i = 0; i < styled.length; i += 1) {
      const e = styled[i];
      const eid = 'tpe-' + e.idx;
      const mIdx = pal.indexOf(e.col);
      parts.push('<path id="' + eid + '" d="' + e.d + '" fill="none" stroke="' + (e.isAct || (e.alwaysShowIfNonZero && e.n > 0) ? e.col : 'var(--tm-border)') + '" stroke-width="' + e.sw.toFixed(1) + '" stroke-opacity="' + e.op + '"' + (e.dash ? ' stroke-dasharray="5,4"' : '') + ((e.isAct || (e.alwaysShowIfNonZero && e.n > 0)) && mIdx >= 0 ? ' marker-end="url(#tpa-' + mIdx + ')"' : '') + '/>');
      if (e.doAnim) {
        parts.push('<circle r="4.2" fill="' + e.col + '" stroke="var(--tm-bg)" stroke-width="1.2" class="topo-packet"><animateMotion dur="1.7s" repeatCount="indefinite" rotate="auto"><mpath href="#' + eid + '"/></animateMotion></circle>');
      }
    }

    const holderKey = (topoMode === 'now' || topoMode === 'causal') ? globalStatus.holder : '';
    const selKey = selectedTopoEdge ? '' : (selectedTopoNode || holderKey || 'O');
    const subFor = (id, fb) => {
      const a = actorByKey.get(id);
      if (topoMode === 'cost' && a) return fmtCost(a.costJpy) + ' (' + Math.round((a.costJpy / costTot) * 100) + '%)';
      if (topoMode === 'stall' && a) return fmtDur(a.totalDurationMs);
      return fb;
    };

    const drawNode = (id, x, y, w, h, title, sub, color, isCircle) => {
      const liveEntry = liveNodeMap.get(id);
      const isLive = Boolean(liveEntry);
      const dim = !isLive && !activeNodes.has(id);
      const isSel = selKey === id;
      const isH = holderKey === id;
      const badgeText = isLive ? liveEntry.label : (isH ? (globalStatus.kind === 'error' ? 'Action required' : globalStatus.kind === 'ok' ? 'Done ✓' : '') : '');
      const badgeColor = isLive ? 'var(--tm-blue)' : color;
      const pulse = isLive
        ? (isCircle
            ? '<circle cx="' + x + '" cy="' + y + '" r="58" fill="none" stroke="var(--tm-blue)" stroke-width="2.6" opacity="0.9"><animate attributeName="opacity" values="0.95;0.2;0.95" dur="1.5s" repeatCount="indefinite"/></circle>'
            : '<rect x="' + (x - w/2 - 6) + '" y="' + (y - h/2 - 6) + '" width="' + (w + 12) + '" height="' + (h + 12) + '" rx="14" fill="none" stroke="var(--tm-blue)" stroke-width="2.6" opacity="0.9"><animate attributeName="opacity" values="0.95;0.2;0.95" dur="1.5s" repeatCount="indefinite"/></rect>')
        : (isH && !isCircle ? '<rect x="' + (x - w/2 - 5) + '" y="' + (y - h/2 - 5) + '" width="' + (w + 10) + '" height="' + (h + 10) + '" rx="13" fill="none" stroke="' + color + '" stroke-width="2.2"/>' : '');
      const selRing = isSel
        ? (isCircle
            ? '<circle cx="' + x + '" cy="' + y + '" r="61" fill="none" stroke="var(--tm-fg)" stroke-width="1.6" stroke-dasharray="3,2"/>'
            : '<rect x="' + (x - w/2 - 3) + '" y="' + (y - h/2 - 3) + '" width="' + (w + 6) + '" height="' + (h + 6) + '" rx="12" fill="none" stroke="var(--tm-fg)" stroke-width="1.6" stroke-dasharray="3,2"/>')
        : '';
      const bw = Math.max(76, pillWidth(badgeText, 76));
      const badgeHtml = badgeText
        ? '<rect x="' + (x - bw/2).toFixed(1) + '" y="' + (y - h/2 - 21) + '" width="' + bw + '" height="18" rx="9" fill="' + badgeColor + '"/><text x="' + x + '" y="' + (y - h/2 - 8) + '" text-anchor="middle" fill="var(--tm-bg)" font-weight="700" font-size="11">' + esc(badgeText) + '</text>'
        : '';
      const shape = isCircle
        ? '<circle class="tm-node-dot" cx="' + x + '" cy="' + y + '" r="52" fill="var(--tm-card)" stroke="' + (isLive ? 'var(--tm-blue)' : (dim ? 'var(--tm-border)' : color)) + '" stroke-width="' + (isSel || isLive ? 2.8 : 2.1) + '"/>'
        : '<rect class="tm-node-box" x="' + (x - w/2) + '" y="' + (y - h/2) + '" width="' + w + '" height="' + h + '" rx="10" fill="var(--tm-card)" stroke="' + (isLive ? 'var(--tm-blue)' : (dim ? 'var(--tm-border)' : color)) + '" stroke-width="' + (isSel || isLive ? 2.6 : 1.9) + '"/>';
      return '<g class="tm-svg-node" data-topo-node="' + id + '" opacity="' + (dim ? '0.42' : '1') + '">' + pulse + selRing + shape +
        '<text x="' + x + '" y="' + (y - 3) + '" text-anchor="middle" font-weight="700" font-size="12" fill="' + (isLive ? 'var(--tm-link)' : (dim ? 'var(--tm-muted)' : color)) + '">' + esc(title) + '</text>' +
        '<text x="' + x + '" y="' + (y + 14) + '" text-anchor="middle" class="tm-svg-muted">' + esc(sub) + '</text>' + badgeHtml + '</g>';
    };

    parts.push(drawNode('O', cx, cy, 104, 104, 'O: Orchestrator', subFor('O', 'Rulings ×' + L.triageCount), 'var(--tm-warn)', true));
    parts.push(drawNode('H', 420, 50, 148, 46, 'H: Human', globalStatus.holder === 'H' ? 'Awaiting approval' : ('hreq ×' + L.humanReqCount), 'var(--tm-err)', false));
    parts.push(drawNode('R', 682, 134, 140, 48, 'R: Research', subFor('R', 'inspect ×' + L.inspectCount), 'var(--tm-blue)', false));
    parts.push(drawNode('A', 682, 308, 152, 52, 'A: Implement', subFor('A', 'run ' + L.implCount + ' / fix ' + L.fixCount), 'var(--tm-link)', false));
    parts.push(drawNode('M', 468, 398, 148, 48, 'M: Unit tests', subFor('M', '✓' + L.unitPass + ' / ✕' + L.unitFail), 'var(--tm-green)', false));
    parts.push(drawNode('Q', 186, 354, 152, 50, 'Q: Review', subFor('Q', '✓' + L.reviewPass + ' / ✕' + L.reviewFail), 'var(--tm-purple)', false));
    parts.push(drawNode('T', 148, 224, 148, 48, 'T: Integration', '✓' + L.integTestPass + ' / ✕' + L.integTestFail, 'var(--tm-green)', false));
    parts.push(drawNode('S', 186, 102, 156, 48, 'Review integration', '✓' + L.integRevPass + ' / ✕' + Math.max(L.integRevFail, L.failedBatches), 'var(--tm-orange)', false));

    for (let i = 0; i < styled.length; i += 1) {
      const e = styled[i];
      if (!e.showPill || !e.label) continue;
      const pw = pillWidth(e.label, 66);
      const isEdgeSel = selectedTopoEdge === e.key;
      parts.push('<g class="tm-svg-edge-pill' + (isEdgeSel ? ' is-selected' : '') + '" data-topo-edge="' + esc(e.key) + '"><rect class="tm-edge-pill-bg" x="' + (e.lx - pw/2).toFixed(1) + '" y="' + (e.ly - 10).toFixed(1) + '" width="' + pw + '" height="20" rx="10" fill="var(--tm-card)" stroke="' + e.col + '" stroke-opacity="0.85" stroke-width="1.2"/><text x="' + e.lx + '" y="' + (e.ly + 4) + '" text-anchor="middle" font-size="11.5" font-weight="600" fill="' + e.col + '">' + esc(e.label) + '</text></g>');
    }

    const animTxt = liveNodeMap.size > 0
      ? 'Active stage'
      : globalStatus.kind === 'error'
        ? 'Blocked (action required)'
        : 'Idle (waiting / done)';
    parts.push('<line x1="36" y1="462" x2="804" y2="462" stroke="var(--tm-border-soft)" stroke-width="1"/>');
    parts.push('<line x1="56" y1="480" x2="86" y2="480" stroke="var(--tm-err)" stroke-width="3"/><text x="94" y="484" class="tm-svg-muted">Focus / failure path</text>');
    parts.push('<line x1="210" y1="480" x2="240" y2="480" stroke="var(--tm-border)" stroke-width="1.5"/><text x="248" y="484" class="tm-svg-muted">Other paths</text>');
    parts.push('<circle cx="362" cy="480" r="3.8" fill="' + (liveNodeMap.size > 0 ? 'var(--tm-link)' : 'var(--tm-muted)') + '"/><text x="372" y="484" class="tm-svg-muted">' + esc(animTxt) + '</text>');
    parts.push('<text x="580" y="484" class="tm-svg-muted">Click a node or label to see findings</text>');
    parts.push('</svg>');
    return parts.join('');
  }

  function buildTopoRightPaneHtml(ctx, globalStatus, scopeSlug){
    const isAll = scopeSlug === '__all__';
    const scopeLabel = isAll ? 'Entire session' : scopeSlug;
    if (selectedTopoEdge) {
      const edgeTitles = {
        'S-O': 'Integration review failed / Quality alerts',
        'T-O': 'Integration tests failed / Quality alerts',
        'Q-A': 'Unit review rejected / Findings',
        'M-A': 'Unit tests failed / Returned',
        'O-H': 'Human decision / Escalation',
        'Q-O': 'Automated ruling history',
        'O-R': 'Preflight research',
        'R-A': 'Research handoff',
        'O-A': 'Development assignments',
        'A-M': 'Unit test history',
        'M-Q': 'Unit review history',
        'Q-T': 'Integration test history',
        'T-S': 'Staging history'
      };
      const edgeTitle = edgeTitles[selectedTopoEdge] || selectedTopoEdge;
      const findings = collectFindingsForEdge(selectedTopoEdge, ctx, scopeSlug);
      const isErrEdge = selectedTopoEdge === 'S-O' || selectedTopoEdge === 'T-O' || selectedTopoEdge === 'Q-A' || selectedTopoEdge === 'M-A' || selectedTopoEdge === 'O-H';
      return '<div class="tm-topo-right ' + (isErrEdge ? 'is-error' : 'is-active') + '">' +
        '<div class="tm-panel">' +
          '<div class="tm-rp-head"><span class="tm-rp-title' + (isErrEdge ? ' tm-c-err' : '') + '">' + esc(edgeTitle) + '</span><span class="tm-rp-scope">' + findings.length + ' · ' + esc(scopeLabel) + '</span></div>' +
          renderFindingsListHtml(findings, edgeTitle) +
        '</div>' +
        '<div class="tm-rp-actions">' +
          '<button type="button" class="btn" data-topo-clear-edge="1">View nodes</button>' +
          '<button type="button" class="btn" data-goto-nav="details">Detailed log</button>' +
        '</div>' +
      '</div>';
    }

    const nid = selectedTopoNode || globalStatus.holder || 'O';
    const meta = ACTOR_META[nid] || ACTOR_META.O;
    const pendingH = ctx.pendingHreqs[0] || null;
    const actorObj = ctx.actorSummaries.find((a) => a.actor === nid) || null;
    const focusSlug = !isAll ? scopeSlug : (pendingH ? pendingH.workOrderId : globalStatus.actionSlug || '');
    const focusItem = focusSlug ? ctx.items.find((it) => it && it.slug === focusSlug) : null;

    if ((nid === 'H' || nid === globalStatus.holder) && (pendingH || globalStatus.kind === 'error')) {
      const reason = pendingH ? (pendingH.summary || pendingH.reason) : globalStatus.reason;
      const affected = pendingH && Array.isArray(pendingH.affectedWorkOrders) && pendingH.affectedWorkOrders.length ? pendingH.affectedWorkOrders.join(', ') : (focusSlug || (globalStatus.target || '-'));
      const activeBatch = flowState.worktree && flowState.worktree.activeBatch ? flowState.worktree.activeBatch : null;
      const showBatchBtns = nid === 'S' && activeBatch && activeBatch.batchId && (activeBatch.status === 'FAILED' || activeBatch.status === 'READY_TO_PROMOTE');
      const live = focusItem ? getLiveInfoForSlug(focusSlug, focusItem, ctx.holders).isLive : false;
      const btns = [];
      if (showBatchBtns) {
        btns.push('<button type="button" class="btn btn-danger" data-batch-action="promote" data-batch-id="' + esc(activeBatch.batchId) + '">Retry integration</button>');
        btns.push('<button type="button" class="btn" data-batch-action="discard" data-batch-id="' + esc(activeBatch.batchId) + '">Discard batch</button>');
      } else if (focusItem && (focusItem.stage === 'AWAITING_DESIGN_APPROVAL' || focusItem.stage === 'AWAITING_MERGE_APPROVAL')) {
        btns.push('<button type="button" class="btn btn-primary" data-orch-action="approve" data-orch-slug="' + esc(focusSlug) + '">Approve</button>');
      } else if (focusItem && (focusItem.stage === 'VERIFY_FAILED' || focusItem.stage === 'BLOCKED') && !live) {
        btns.push('<button type="button" class="btn btn-danger" data-orch-action="retry" data-orch-slug="' + esc(focusSlug) + '">Run again</button>');
      }
      if (focusSlug && !showBatchBtns) {
        btns.push('<button type="button" class="btn" data-topo-reinstruct="' + esc(focusSlug) + '">Revise instructions</button>');
      }
      return '<div class="tm-topo-right is-error">' +
        '<div class="tm-panel">' +
          '<div class="tm-rp-head"><span class="tm-rp-title tm-c-err">🔴 ' + esc(globalStatus.title) + '</span><span class="tm-rp-scope">Target: ' + esc(scopeLabel) + '</span></div>' +
          ((focusSlug || globalStatus.target) ? '<div class="mono"><strong>' + esc(focusSlug || globalStatus.target) + '</strong></div>' : '') +
          '<div class="tm-rp-box"><strong class="tm-c-err">Reason for hold</strong><span>' + esc(reason) + '</span></div>' +
          '<div class="tm-rp-box"><strong>Impact</strong><span class="tm-c-muted">' + esc(affected) + '</span></div>' +
          '<div class="tm-rp-box"><strong>Evidence</strong><div class="orch-item-actions"><button type="button" class="btn" data-goto-nav="details">Failure log</button><button type="button" class="btn" data-goto-perf="git">Git layout</button><button type="button" class="btn" data-goto-perf="proctime">Process Time</button></div></div>' +
          (focusSlug ? '<div class="tm-rp-box"><strong>Causal trace</strong>' + renderTrailHtml(focusSlug, ctx) + '</div>' : '') +
        '</div>' +
        '<div class="tm-rp-actions">' + (btns.join('') || '<button type="button" class="btn" data-goto-nav="details">View detailed log</button>') + '</div>' +
      '</div>';
    }

    const kvRows = [];
    if (!isAll) {
      const task = ctx.tasks.find((t) => t && t.workOrderId === scopeSlug);
      if (task) {
        kvRows.push(['Status', task.status]);
        kvRows.push(['Owner', task.currentActor + ':' + task.currentStage]);
        kvRows.push(['Count', String(task.spanCount || 0) + '']);
        kvRows.push(['Total time', fmtDur(task.totalDurationMs)]);
        kvRows.push(['Cost', fmtCost(task.costJpy)]);
      } else {
        kvRows.push(['Target', scopeSlug]);
        kvRows.push(['Status', focusItem ? getOrchStageMeta(focusItem.stage).label : 'No data']);
      }
    } else if (actorObj) {
      const ch = cachePct(actorObj.inputTokens, actorObj.cachedTokens);
      kvRows.push(['Runs / failures', actorObj.count + ' / ' + actorObj.failedCount]);
      kvRows.push(['Total process time', fmtDur(actorObj.totalDurationMs)]);
      kvRows.push(['Cache rate', actorObj.inputTokens === 0 ? 'None' : (nid === 'Q' ? ch + '% (by design)' : ch + '%')]);
      kvRows.push(['Cost', fmtCost(actorObj.costJpy)]);
      kvRows.push(['Estimated I/O', fmtBytesApprox((actorObj.inputTokens + actorObj.outputTokens) * BYTES_PER_TOK)]);
    } else {
      kvRows.push(['Current status', globalStatus.title]);
      kvRows.push(['Tasks', String(ctx.items.length || ctx.tasks.length) + '']);
      kvRows.push(['Total time', ctx.totals ? fmtDur(ctx.totals.totalDurationMs) : '-']);
    }
    const nodeEdgeKey = nid === 'Q' ? 'Q-A' : nid === 'M' ? 'M-A' : nid === 'T' ? 'T-O' : nid === 'S' ? 'S-O' : nid === 'H' ? 'O-H' : '';
    const recentFindings = nodeEdgeKey ? collectFindingsForEdge(nodeEdgeKey, ctx, scopeSlug).slice(0, 3) : [];

    return '<div class="tm-topo-right ' + meta.cls + '">' +
      '<div class="tm-panel">' +
        '<div class="tm-rp-head"><span class="tm-rp-title">' + esc(meta.short) + '</span><span class="tm-rp-scope">Target: ' + esc(scopeLabel) + '</span></div>' +
        '<div class="tm-c-muted">' + esc(meta.desc) + '</div>' +
        '<div class="tm-rp-box">' + kvRows.map(([k, v]) => '<div class="tm-rp-kv"><span class="tm-rp-k">' + esc(k) + '</span><span class="tm-rp-v">' + esc(v) + '</span></div>').join('') + '</div>' +
        (recentFindings.length > 0 ? '<div class="tm-rp-box"><strong>Latest findings / failures</strong>' + renderFindingsListHtml(recentFindings, meta.short) + '</div>' : '') +
        (focusSlug ? '<div class="tm-rp-box"><strong>Causal trace</strong>' + renderTrailHtml(focusSlug, ctx) + '</div>' : '') +
      '</div>' +
      '<div class="tm-rp-actions">' +
        '<button type="button" class="btn" data-goto-perf="proctime">Process Time</button>' +
        '<button type="button" class="btn" data-goto-perf="git">Git layout</button>' +
      '</div>' +
    '</div>';
  }

  function buildSwarmFlowBoardInnerHtml(ctx, globalStatus){
    const hasData = ctx.items.length > 0 || ctx.holders.length > 0 || ctx.tasks.length > 0 || ctx.procs.length > 0 || ctx.events.length > 0;
    if (!hasData) return '';
    const scopeSlug = topoScope !== '__all__' && (ctx.items.some((i) => i.slug === topoScope) || ctx.tasks.some((t) => t.workOrderId === topoScope)) ? topoScope : '__all__';
    const L = computeLoopCounts(ctx, scopeSlug);
    const integGates = (L.integTestPass + L.integTestFail + L.integRevPass + L.integRevFail) || L.failedBatches;
    const gates = L.unitPass + L.unitFail + L.reviewPass + L.reviewFail + (scopeSlug === '__all__' ? integGates : 0);
    const fails = L.unitFail + L.reviewFail + (scopeSlug === '__all__' ? L.integFail : 0);
    const gateLabel = gates === 0 ? 'Gate not run' : ('Gate failure rate ' + (Math.round((fails / gates) * 1000) / 10) + '% (' + fails + '/' + gates + ')');
    const gateCls = gates === 0 ? '' : (fails / gates >= 0.2 ? 'is-error' : 'is-warn');

    const allSlugs = [];
    const seenSlugs = new Set();
    for (let i = 0; i < ctx.items.length; i += 1) {
      const s = String(ctx.items[i] && ctx.items[i].slug || '');
      if (s && !seenSlugs.has(s)) { seenSlugs.add(s); allSlugs.push(s); }
    }
    for (let i = 0; i < ctx.tasks.length; i += 1) {
      const s = String(ctx.tasks[i] && ctx.tasks[i].workOrderId || '');
      if (s && s !== 'repo-main' && !seenSlugs.has(s)) { seenSlugs.add(s); allSlugs.push(s); }
    }

    const recentEvents = ctx.events.slice(-3);
    const causalHtml = recentEvents.length > 0
      ? '<div class="tm-causal-bar"><span class="tm-c-muted"><strong>Incident timeline:</strong></span>' + recentEvents.map((ev, i) => {
          const c = ev.severity === 'error' ? 'is-error' : ev.status === 'RUNNING' ? 'is-active' : ev.severity === 'warn' ? 'is-warn' : 'is-ok';
          return (i > 0 ? '<span class="tm-c-muted">→</span>' : '') + '<span class="tm-causal-chip ' + c + '">' + esc((fmtClock(ev.timestamp).slice(0,5) ? fmtClock(ev.timestamp).slice(0,5) + ' ' : '') + (ev.title || ev.kind || '')) + '</span>';
        }).join('') + '</div>'
      : '';

    const laneRowsHtml = ctx.items.slice(0, 8).map((item) => {
      const slug = String(item && item.slug || '');
      const st = String(item && item.stage || '');
      const meta = getOrchStageMeta(st);
      const liveInfo = getLiveInfoForSlug(slug, item, ctx.holders);
      const disp = liveInfo.isLive ? { label: liveInfo.activeLabel, cls: 'is-active', group: 'active' } : meta;
      const reason = liveInfo.isLive ? '' : meta.group === 'queued' ? queueWait(item, ctx.q).detail : item.blockedReason;
      const btns = [];
      if (st === 'AWAITING_DESIGN_APPROVAL' || st === 'AWAITING_MERGE_APPROVAL') {
        btns.push('<button type="button" class="orch-action-btn is-approve" data-orch-action="approve" data-orch-slug="' + esc(slug) + '">Approve</button>');
      } else if ((st === 'VERIFY_FAILED' || st === 'BLOCKED') && !liveInfo.isLive) {
        btns.push('<button type="button" class="orch-action-btn" data-orch-action="retry" data-orch-slug="' + esc(slug) + '">Run again</button>');
      }
      if (st !== 'MERGED' && st !== 'CANCELLED' && st !== 'DISCARDED') {
        btns.push('<button type="button" class="orch-action-btn is-cancel" data-orch-action="cancel" data-orch-slug="' + esc(slug) + '" aria-label="Cancel">×</button>');
      }
      const rowCls = disp.group === 'active' ? 'is-active' : disp.group === 'error' ? 'is-error' : disp.group === 'waiting' ? 'is-waiting' : '';
      return '<div class="tm-lane-row ' + rowCls + '">' +
        '<div class="tm-lane-main"><span class="orch-dot ' + disp.cls + '" aria-hidden="true"></span><span class="orch-item-slug">' + esc(slug) + '</span><span class="orch-stage-pill ' + disp.cls + '">' + esc(disp.label) + '</span></div>' +
        '<span class="orch-item-actions">' + btns.join('') + '</span>' +
        (reason ? '<div class="tm-lane-reason">' + esc(reason) + '</div>' : '') +
      '</div>';
    }).join('');

    const activeBatch = flowState.worktree && flowState.worktree.activeBatch ? flowState.worktree.activeBatch : null;
    const batchBtns = activeBatch && activeBatch.batchId && (activeBatch.status === 'READY_TO_PROMOTE' || activeBatch.status === 'FAILED')
      ? '<div class="tm-lane-row"><span><strong>Batch:</strong> <code>' + esc(activeBatch.batchId) + '</code> (' + esc(activeBatch.status) + ')</span><span class="orch-item-actions"><button type="button" class="swarm-group-btn" data-batch-action="promote" data-batch-id="' + esc(activeBatch.batchId) + '">Retry integration</button><button type="button" class="swarm-group-btn" data-batch-action="discard" data-batch-id="' + esc(activeBatch.batchId) + '">Discard batch</button></span></div>'
      : '';

    const modeBtns = [['now','Current'],['causal','Trace'],['stall','Delays'],['cost','Costs']].map(([k, l]) =>
      '<button type="button" class="tm-seg-btn' + (topoMode === k ? ' is-active' : '') + '" data-tmode="' + k + '">' + l + '</button>'
    ).join('');

    return '<div class="tm-card">' +
      '<div class="tm-card-head">' +
        '<div class="flow-header-left"><h2 class="tm-card-title">Topology (control loop and incident tracking)</h2><span class="tm-pill ' + gateCls + '">' + esc(gateLabel) + '</span></div>' +
        '<div class="flow-header-actions">' +
          '<div class="tm-seg" role="tablist" aria-label="Topology view">' + modeBtns + '</div>' +
        '</div>' +
      '</div>' +
      '<div class="tm-toolbar">' +
        '<span class="tm-card-sub">' + (tfMode === '1h' && selectedHourKey ? ('Hour in focus: ' + esc(selectedHourKey)) : 'Radial layout around O. Unrelated paths are dimmed.') + '</span>' +
        '<select class="tm-select" id="tmTopoScopeSel" aria-label="Scope">' +
          '<option value="__all__"' + (scopeSlug === '__all__' ? ' selected' : '') + '>Entire session</option>' +
          allSlugs.map((s) => '<option value="' + esc(s) + '"' + (scopeSlug === s ? ' selected' : '') + '>' + esc(s) + '</option>').join('') +
        '</select>' +
      '</div>' +
      '<div class="swarm-flow-grid">' +
        '<div class="tm-topo-left">' +
          '<div class="tm-svg-box">' + buildTopoSvg(ctx, globalStatus, scopeSlug) + '</div>' +
          causalHtml +
          (laneRowsHtml || batchBtns ? '<div class="tm-lane-strip">' + laneRowsHtml + batchBtns + '</div>' : '') +
        '</div>' +
        buildTopoRightPaneHtml(ctx, globalStatus, scopeSlug) +
      '</div>' +
    '</div>';
  }

  function buildFourLoopCardsHtml(ctx){
    const L = computeLoopCounts(ctx, '__all__');
    const qActor = ctx.actorSummaries.find((a) => a.actor === 'Q');
    const revTot = L.reviewPass + L.reviewFail;
    const revFailRate = revTot > 0 ? (Math.round((L.reviewFail / revTot) * 1000) / 10) + '%' : 'Not run';
    const cards = [
      { cls:'is-blue', title:'① O × Worker', desc:'Planning and research through implementation', rows:[['Assignments', String(L.implCount + L.triageCount) + ' '],['R research', String(L.inspectCount) + ' '],['Implementation fixes', String(L.fixCount) + ' ']] },
      { cls:'is-green', title:'② Worker', desc:'Self-correction after failed unit checks', rows:[['Unit checks', String(L.unitPass + L.unitFail) + ' '],['Failed', String(L.unitFail) + ' '],['Integration', String(L.mergeCount) + ' ']] },
      { cls:'is-purple', title:'③ Worker × Quality', desc:'Review cycles and evaluation costs', rows:[['Review', String(revTot) + ' '],['Rejection rate', revFailRate],['Evaluation cost', fmtCost(qActor ? qActor.costJpy : 0)]] },
      { cls:'is-warn', title:'④ O × Quality', desc:'Automated rulings and escalation to humans', rows:[['Auto rulings', String(L.triageCount) + ' '],['Integration failed', String(L.integFail) + ' '],['Escalated', String(L.humanReqCount) + ' ']] }
    ];
    return '<div class="tm-card"><div class="tm-card-head"><span class="swarm-table-caption">Analysis by control loop</span><span class="tm-card-sub">Session totals</span></div><div class="tm-loop-grid">' +
      cards.map((c) => '<div class="tm-loop-card"><div class="tm-loop-title ' + c.cls + '">' + esc(c.title) + '</div><div class="tm-loop-desc">' + esc(c.desc) + '</div><div class="tm-loop-metrics">' + c.rows.map(([k, v]) => '<div class="tm-loop-row"><span>' + esc(k) + '</span><span class="mono"><strong>' + esc(v) + '</strong></span></div>').join('') + '</div></div>').join('') +
    '</div></div>';
  }

  function buildSwarmTableInnerHtml(ctx){
    const q = procSearch.trim().toLowerCase();
    const procs = ctx.procs.filter((p) => !q || String(p && p.workOrderId || '').toLowerCase().includes(q) || String(p && p.category || '').toLowerCase().includes(q));
    const tasks = ctx.tasks.filter((t) => !q || String(t && t.workOrderId || '').toLowerCase().includes(q));
    let hasToolbar = false;
    let html = '';
    const statusPillCls = (st) => st === 'RUNNING' ? 'is-running' : st === 'PASSED' ? 'is-passed' : (st === 'FAILED' || st === 'HALTED') ? 'is-failed' : st === 'BLOCKED' ? 'is-blocked' : '';
    const summarizeStatus = (rows) => rows.some((r) => r && r.status === 'RUNNING') ? 'RUNNING' : rows.some((r) => r && (r.status === 'FAILED' || r.status === 'HALTED')) ? 'FAILED' : rows.some((r) => r && r.status === 'BLOCKED') ? 'BLOCKED' : 'PASSED';
    const renderBarTd = (text, val, maxVal) => {
      const num = Math.max(0, Number(val) || 0);
      const pct = maxVal > 0 && num > 0 ? Math.max(4, Math.min(100, Math.round((num / maxVal) * 100))) : 0;
      const lvl = loadLevel(num, maxVal);
      const svg = pct > 0 ? '<svg class="swarm-bar-svg" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true"><rect class="swarm-bar-fill is-load-' + lvl + '" x="0" y="0" width="' + pct + '" height="100" rx="4"/></svg>' : '';
      return '<td class="num swarm-metric-td"><div class="swarm-bar-cell">' + svg + '<span class="swarm-bar-val">' + esc(text) + '</span></div></td>';
    };
    const renderCmtTd = (label, quote, slug) =>
      '<td class="swarm-act-col"><button type="button" class="swarm-row-comment-btn" data-comment-kind="swarm-row"' + (slug ? ' data-comment-task="' + esc(slug) + '"' : '') + ' data-comment-label="' + esc(label) + '" data-comment-quote="' + esc(quote) + '" title="Comment on this task" aria-label="' + esc('Comment on ' + label) + '">💬</button></td>';
    const ixMap = ctx.telemetry && ctx.telemetry.taskInteractions ? ctx.telemetry.taskInteractions : {};
    const renderInlineIx = (slug) => {
      const ix = ixMap[slug]; if (!ix) return '';
      const r = Number(ix.requestsToO) || 0, rw = Number(ix.reworkCount) || 0, d = Number(ix.directivesFromO) || 0;
      if (r === 0 && rw === 0) return '';
      return '<span class="swarm-inline-ix">' + esc(rw > 0 ? ('Returned ' + rw) : ('Instructions ' + d + ' / requests ' + r)) + '</span>';
    };
    const renderKeyIx = (slug) => {
      const ix = ixMap[slug]; if (!ix) return '';
      const d = Number(ix.directivesFromO) || 0, r = Number(ix.requestsToO) || 0, rw = Number(ix.reworkCount) || 0;
      const chips = [];
      if (d > 0) chips.push('<span class="swarm-key-ix-chip">Instruction ' + d + '</span>');
      if (r > 0) chips.push('<span class="swarm-key-ix-chip is-warn">Request ' + r + '</span>');
      if (rw > 0) chips.push('<span class="swarm-key-ix-chip is-hot">Returned ' + rw + '</span>');
      return chips.length > 0 ? '<div class="swarm-key-ix-row">' + chips.join('') + '</div>' : '';
    };

    if (procs.length > 0) {
      hasToolbar = true;
      const maxDur = Math.max(1, ...procs.map((p) => Number(p.totalDurationMs) || 0));
      const maxTok = Math.max(1, ...procs.map((p) => Number(p.totalTokens) || 0));
      const maxCost = Math.max(1, ...procs.map((p) => Number(p.costJpy) || 0));
      const buildGroups = (keyFn) => {
        const map = new Map();
        const order = [];
        for (let i = 0; i < procs.length; i += 1) {
          const p = procs[i]; const key = keyFn(p);
          let rows = map.get(key);
          if (!rows) { rows = []; map.set(key, rows); order.push(key); }
          rows.push(p);
        }
        return order.map((key) => {
          const rows = map.get(key);
          let countSum = 0, durSum = 0, tokSum = 0, costSum = 0;
          for (let i = 0; i < rows.length; i += 1) {
            countSum += Number(rows[i].count) || 0;
            durSum += Math.max(0, Number(rows[i].totalDurationMs) || 0);
            tokSum += Math.max(0, Number(rows[i].totalTokens) || 0);
            costSum += Math.max(0, Number(rows[i].costJpy) || 0);
          }
          return { key, rows, status: summarizeStatus(rows), countSum, totalDurationMs: durSum, totalTokens: tokSum, costJpy: costSum };
        });
      };
      let theadHtml = '', rowsHtml = '';
      if (swarmTableGroupMode === 'chronological') {
        theadHtml = '<tr><th>Task</th><th>Process</th><th>Status</th><th class="num">Count</th><th class="num">Time</th><th class="num">Tokens</th><th class="num">Cost</th><th class="swarm-act-col">Comment</th></tr>';
        rowsHtml = procs.map((p) => {
          const slug = String(p.workOrderId || ''), cat = String(p.category || ''), st = String(p.status || '');
          return '<tr><td><code>' + esc(slug) + '</code>' + renderInlineIx(slug) + '</td><td><span class="swarm-proc-tag">' + esc(cat) + '</span></td><td><span class="swarm-status-pill ' + statusPillCls(st) + '">' + esc(st) + '</span></td><td class="num">' + esc(String(p.count || 0)) + '</td>' + renderBarTd(fmtDur(p.totalDurationMs), p.totalDurationMs, maxDur) + renderBarTd(fmtTok(p.totalTokens), p.totalTokens, maxTok) + renderBarTd(fmtCost(p.costJpy), p.costJpy, maxCost) + renderCmtTd('Execution flow: ' + slug + ' (' + cat + ')', slug + ' | ' + cat + ' | ' + st, slug) + '</tr>';
        }).join('');
      } else if (swarmTableGroupMode === 'process') {
        const groups = buildGroups((p) => String(p.category || ''));
        const gMaxD = Math.max(1, ...groups.map((g) => g.totalDurationMs));
        const gMaxT = Math.max(1, ...groups.map((g) => g.totalTokens));
        const gMaxC = Math.max(1, ...groups.map((g) => g.costJpy));
        theadHtml = '<tr><th>Process</th><th>Task</th><th>Status</th><th class="num">Count</th><th class="num">Time</th><th class="num">Tokens</th><th class="num">Cost</th><th class="swarm-act-col">Comment</th></tr>';
        rowsHtml = groups.map((g) => {
          const headRow = '<tr class="swarm-group-row"><td class="swarm-group-key-cell" rowspan="' + (g.rows.length + 1) + '"><span class="swarm-proc-tag">' + esc(g.key) + '</span><span class="swarm-group-key-meta">' + g.rows.length + 'Task</span></td><td>Total</td><td><span class="swarm-status-pill ' + statusPillCls(g.status) + '">' + esc(g.status) + '</span></td><td class="num">' + g.countSum + '</td>' + renderBarTd(fmtDur(g.totalDurationMs), g.totalDurationMs, gMaxD) + renderBarTd(fmtTok(g.totalTokens), g.totalTokens, gMaxT) + renderBarTd(fmtCost(g.costJpy), g.costJpy, gMaxC) + renderCmtTd('Execution flow: ' + g.key + ' (total)', g.key + ' | Total | ' + g.status, g.key) + '</tr>';
          const childRows = g.rows.map((p, idx) => {
            const slug = String(p.workOrderId || ''), cat = String(p.category || ''), st = String(p.status || '');
            return '<tr class="' + (idx === g.rows.length - 1 ? 'swarm-group-end' : '') + '"><td><code>' + esc(slug) + '</code>' + renderInlineIx(slug) + '</td><td><span class="swarm-status-pill ' + statusPillCls(st) + '">' + esc(st) + '</span></td><td class="num">' + esc(String(p.count || 0)) + '</td>' + renderBarTd(fmtDur(p.totalDurationMs), p.totalDurationMs, maxDur) + renderBarTd(fmtTok(p.totalTokens), p.totalTokens, maxTok) + renderBarTd(fmtCost(p.costJpy), p.costJpy, maxCost) + renderCmtTd('Execution flow: ' + slug + ' (' + cat + ')', slug + ' | ' + cat + ' | ' + st, slug) + '</tr>';
          }).join('');
          return headRow + childRows;
        }).join('');
      } else {
        const groups = buildGroups((p) => String(p.workOrderId || ''));
        const gMaxD = Math.max(1, ...groups.map((g) => g.totalDurationMs));
        const gMaxT = Math.max(1, ...groups.map((g) => g.totalTokens));
        const gMaxC = Math.max(1, ...groups.map((g) => g.costJpy));
        theadHtml = '<tr><th>Task</th><th>Process</th><th>Status</th><th class="num">Count</th><th class="num">Time</th><th class="num">Tokens</th><th class="num">Cost</th><th class="swarm-act-col">Comment</th></tr>';
        rowsHtml = groups.map((g) => {
          const hot = Boolean(ixMap[g.key] && ixMap[g.key].isHotspot);
          const headRow = '<tr class="swarm-group-row"><td class="swarm-group-key-cell' + (hot ? ' is-hotspot' : '') + '" rowspan="' + (g.rows.length + 1) + '"><code>' + esc(g.key) + '</code><span class="swarm-group-key-meta">' + g.rows.length + (g.rows.length === 1 ? ' stage' : ' stages') + '</span>' + renderKeyIx(g.key) + '</td><td>Total</td><td><span class="swarm-status-pill ' + statusPillCls(g.status) + '">' + esc(g.status) + '</span></td><td class="num">' + g.countSum + '</td>' + renderBarTd(fmtDur(g.totalDurationMs), g.totalDurationMs, gMaxD) + renderBarTd(fmtTok(g.totalTokens), g.totalTokens, gMaxT) + renderBarTd(fmtCost(g.costJpy), g.costJpy, gMaxC) + renderCmtTd('Execution flow: ' + g.key + ' (total)', g.key + ' | Total | ' + g.status, g.key) + '</tr>';
          const childRows = g.rows.map((p, idx) => {
            const slug = String(p.workOrderId || ''), cat = String(p.category || ''), st = String(p.status || '');
            return '<tr class="' + (idx === g.rows.length - 1 ? 'swarm-group-end' : '') + '"><td><span class="swarm-proc-tag">' + esc(cat) + '</span></td><td><span class="swarm-status-pill ' + statusPillCls(st) + '">' + esc(st) + '</span></td><td class="num">' + esc(String(p.count || 0)) + '</td>' + renderBarTd(fmtDur(p.totalDurationMs), p.totalDurationMs, maxDur) + renderBarTd(fmtTok(p.totalTokens), p.totalTokens, maxTok) + renderBarTd(fmtCost(p.costJpy), p.costJpy, maxCost) + renderCmtTd('Execution flow: ' + slug + ' (' + cat + ')', slug + ' | ' + cat + ' | ' + st, slug) + '</tr>';
          }).join('');
          return headRow + childRows;
        }).join('');
      }
      const attRow = ctx.attachments.length > 0
        ? '<tr class="swarm-group-row" data-goto-perf="netio"><td colspan="3"><strong>Source attachments (session_attachments: ' + ctx.attachments.length + ')</strong> <span class="tm-pill is-warn">Optimization opportunity</span></td><td class="num">' + ctx.attachments.length + '</td><td class="num tm-c-muted">-</td><td class="num tm-c-muted">-</td><td class="num tm-c-warn">' + esc(fmtBytesApprox(ctx.attachments.reduce((a, x) => a + (Number(x.sizeBytes) || 0) * BASE64_OVERHEAD, 0))) + '</td><td class="swarm-act-col">→</td></tr>'
        : '';
      html = '<table class="swarm-table"><thead>' + theadHtml + '</thead><tbody>' + rowsHtml + attRow + '</tbody></table>';
    } else if (tasks.length > 0) {
      const maxDur = Math.max(1, ...tasks.map((t) => Number(t.totalDurationMs) || 0));
      const maxTok = Math.max(1, ...tasks.map((t) => Number(t.totalTokens) || 0));
      const maxCost = Math.max(1, ...tasks.map((t) => Number(t.costJpy) || 0));
      const rowsHtml = tasks.map((t) => {
        const slug = String(t.workOrderId || ''), holder = String(t.currentActor || '') + ':' + String(t.currentStage || ''), st = String(t.status || '');
        return '<tr><td><code>' + esc(slug) + '</code></td><td>' + esc(holder) + '</td><td><span class="swarm-status-pill ' + statusPillCls(st) + '">' + esc(st) + '</span></td><td class="num">' + esc(String(t.spanCount || 0)) + '</td>' + renderBarTd(fmtDur(t.totalDurationMs), t.totalDurationMs, maxDur) + renderBarTd(fmtTok(t.totalTokens), t.totalTokens, maxTok) + renderBarTd(fmtCost(t.costJpy), t.costJpy, maxCost) + renderCmtTd('Execution flow: ' + slug, slug + ' | ' + holder + ' | ' + st, slug) + '</tr>';
      }).join('');
      html = '<table class="swarm-table"><thead><tr><th>Task</th><th>Owner</th><th>Status</th><th class="num">Count</th><th class="num">Time</th><th class="num">Tokens</th><th class="num">Cost</th><th class="swarm-act-col">Comment</th></tr></thead><tbody>' + rowsHtml + '</tbody></table>';
    }
    return { hasToolbar, html };
  }

  function miniBarsSvg(values, color){
    const list = values && values.length ? values : [0];
    const mx = Math.max(1, ...list);
    const bw = 90 / list.length;
    const bars = list.map((v, i) => {
      const bh = Math.max(2, (Math.max(0, Number(v) || 0) / mx) * 28);
      return '<rect x="' + (3 + i * bw + 0.5).toFixed(1) + '" y="' + (33 - bh).toFixed(1) + '" width="' + Math.max(1.5, bw - 1).toFixed(1) + '" height="' + bh.toFixed(1) + '" rx="0.8" fill="' + color + '" opacity="' + (i === list.length - 1 ? '1' : '0.7') + '"/>';
    }).join('');
    return '<svg class="tm-res-thumb" viewBox="0 0 96 36" aria-hidden="true">' + bars + '</svg>';
  }

  function buildHourlyChartSvg(buckets, mode, selKey){
    if (!buckets || buckets.length === 0) return '<div class="tm-note-box">No hourly data recorded yet.</div>';
    const W = 840, H = 212, padL = 50, padR = 46, padT = 24, padB = 36;
    const cw = W - padL - padR, ch = H - padT - padB;
    const slot = cw / buckets.length, bw = Math.min(34, slot * 0.62);
    const parts = ['<svg class="tm-svg-resp" viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-label="Hourly chart">'];

    if (mode === 'proctime') {
      const maxDur = Math.max(60000, ...buckets.map((b) => (b.inferMs || 0) + (b.localMs || 0)));
      const maxSp = Math.max(5, ...buckets.map((b) => b.spans || 0));
      [0, 0.5, 1].forEach((r) => {
        const y = padT + ch * (1 - r);
        parts.push('<line x1="' + padL + '" y1="' + y.toFixed(1) + '" x2="' + (W-padR) + '" y2="' + y.toFixed(1) + '" stroke="var(--tm-border-soft)" stroke-width="0.9"/>');
        parts.push('<text x="' + (padL-6) + '" y="' + (y+4).toFixed(1) + '" text-anchor="end" class="tm-svg-muted">' + Math.round((maxDur * r) / 60000) + 'm</text>');
        parts.push('<text x="' + (W-padR+6) + '" y="' + (y+4).toFixed(1) + '" text-anchor="start" fill="var(--tm-link)">' + Math.round(maxSp * r) + '/h</text>');
      });
      parts.push('<text x="' + padL + '" y="14" class="tm-svg-muted">Bars · Total process time (inference + local)</text><text x="' + (W-padR) + '" y="14" text-anchor="end" fill="var(--tm-link)">Line · Runs per hour</text>');
      const pts = [];
      buckets.forEach((b, i) => {
        const cx = padL + i * slot + slot / 2, x = cx - bw / 2, sel = b.hourKey === selKey;
        const infH = ((b.inferMs || 0) / maxDur) * ch, locH = ((b.localMs || 0) / maxDur) * ch;
        const yInf = padT + ch - infH, yLoc = yInf - locH;
        pts.push([cx, padT + ch - ((b.spans || 0) / maxSp) * ch]);
        parts.push('<g class="tm-svg-hour" data-hour="' + esc(b.hourKey) + '"><rect class="tm-hour-hit" x="' + (cx - slot/2 + 1).toFixed(1) + '" y="' + (padT-4) + '" width="' + (slot-2).toFixed(1) + '" height="' + (ch+22) + '" rx="4" fill="' + (sel ? 'rgba(55,148,255,.14)' : 'transparent') + '" stroke="' + (sel ? 'var(--tm-blue)' : 'none') + '" stroke-width="1.2"/>');
        if (b.inferMs > 0) parts.push('<rect x="' + x.toFixed(1) + '" y="' + yInf.toFixed(1) + '" width="' + bw.toFixed(1) + '" height="' + Math.max(2, infH).toFixed(1) + '" rx="1.5" fill="var(--tm-blue)"/>');
        if (b.localMs > 0) parts.push('<rect x="' + x.toFixed(1) + '" y="' + yLoc.toFixed(1) + '" width="' + bw.toFixed(1) + '" height="' + Math.max(2, locH).toFixed(1) + '" rx="1.5" fill="var(--tm-green)"/>');
        parts.push('<text x="' + cx.toFixed(1) + '" y="' + (H-14) + '" text-anchor="middle" class="' + (sel ? 'tm-svg-txt' : 'tm-svg-muted') + '" font-weight="' + (sel ? '700' : '400') + '">' + esc(b.label) + '</text></g>');
        if (isGapAfterHour(buckets, i)) {
          const gx = padL + (i + 1) * slot;
          parts.push('<line x1="' + gx.toFixed(1) + '" y1="' + padT + '" x2="' + gx.toFixed(1) + '" y2="' + (padT+ch+4) + '" stroke="var(--tm-warn)" stroke-dasharray="3,3" stroke-opacity="0.6"/>');
          parts.push('<text x="' + gx.toFixed(1) + '" y="' + (H-14) + '" text-anchor="middle" fill="var(--tm-warn)" font-weight="700">//</text>');
        }
      });
      parts.push('<path d="' + pts.map((p, i) => (i === 0 ? 'M' : 'L') + p[0].toFixed(1) + ',' + p[1].toFixed(1)).join(' ') + '" fill="none" stroke="var(--tm-link)" stroke-width="2.1" pointer-events="none"/>');
    } else if (mode === 'tokens') {
      const maxTok = Math.max(1000, ...buckets.map((b) => (b.inputTokens || 0) + (b.cachedTokens || 0) + (b.outputTokens || 0)));
      [0, 0.5, 1].forEach((r) => {
        const y = padT + ch * (1 - r);
        parts.push('<line x1="' + padL + '" y1="' + y.toFixed(1) + '" x2="' + (W-padR) + '" y2="' + y.toFixed(1) + '" stroke="var(--tm-border-soft)" stroke-width="0.9"/>');
        parts.push('<text x="' + (padL-6) + '" y="' + (y+4).toFixed(1) + '" text-anchor="end" class="tm-svg-muted">' + fmtTok(maxTok * r) + '</text>');
        parts.push('<text x="' + (W-padR+6) + '" y="' + (y+4).toFixed(1) + '" text-anchor="start" fill="var(--tm-green)">' + Math.round(r * 100) + '%</text>');
      });
      const pts = [];
      buckets.forEach((b, i) => {
        const cx = padL + i * slot + slot / 2, x = cx - bw / 2, sel = b.hourKey === selKey;
        const chH = ((b.cachedTokens || 0) / maxTok) * ch, inH = ((b.inputTokens || 0) / maxTok) * ch, outH = ((b.outputTokens || 0) / maxTok) * ch;
        const yC = padT + ch - chH, yI = yC - inH, yO = yI - outH;
        const rate = cachePct(b.inputTokens, b.cachedTokens);
        if ((b.inputTokens || 0) + (b.cachedTokens || 0) > 0) pts.push([cx, padT + ch - (rate / 100) * ch]);
        parts.push('<g class="tm-svg-hour" data-hour="' + esc(b.hourKey) + '"><rect class="tm-hour-hit" x="' + (cx - slot/2 + 1).toFixed(1) + '" y="' + (padT-4) + '" width="' + (slot-2).toFixed(1) + '" height="' + (ch+22) + '" rx="4" fill="' + (sel ? 'rgba(55,148,255,.14)' : 'transparent') + '" stroke="' + (sel ? 'var(--tm-blue)' : 'none') + '" stroke-width="1.2"/>');
        if (b.cachedTokens > 0) parts.push('<rect x="' + x.toFixed(1) + '" y="' + yC.toFixed(1) + '" width="' + bw.toFixed(1) + '" height="' + Math.max(1, chH).toFixed(1) + '" fill="var(--tm-green)" opacity="0.72"/>');
        if (b.inputTokens > 0) parts.push('<rect x="' + x.toFixed(1) + '" y="' + yI.toFixed(1) + '" width="' + bw.toFixed(1) + '" height="' + Math.max(1, inH).toFixed(1) + '" fill="var(--tm-purple)"/>');
        if (b.outputTokens > 0) parts.push('<rect x="' + x.toFixed(1) + '" y="' + yO.toFixed(1) + '" width="' + bw.toFixed(1) + '" height="' + Math.max(1, outH).toFixed(1) + '" fill="var(--tm-orange)"/>');
        parts.push('<text x="' + cx.toFixed(1) + '" y="' + (H-14) + '" text-anchor="middle" class="' + (sel ? 'tm-svg-txt' : 'tm-svg-muted') + '">' + esc(b.label) + '</text></g>');
        if (isGapAfterHour(buckets, i)) {
          const gx = padL + (i + 1) * slot;
          parts.push('<line x1="' + gx.toFixed(1) + '" y1="' + padT + '" x2="' + gx.toFixed(1) + '" y2="' + (padT+ch+4) + '" stroke="var(--tm-warn)" stroke-dasharray="3,3" stroke-opacity="0.6"/>');
          parts.push('<text x="' + gx.toFixed(1) + '" y="' + (H-14) + '" text-anchor="middle" fill="var(--tm-warn)" font-weight="700">//</text>');
        }
      });
      if (pts.length > 1) parts.push('<path d="' + pts.map((p, i) => (i === 0 ? 'M' : 'L') + p[0].toFixed(1) + ',' + p[1].toFixed(1)).join(' ') + '" fill="none" stroke="var(--tm-green)" stroke-width="2" pointer-events="none"/>');
    } else {
      const maxB = Math.max(10000, ...buckets.map((b) => ((b.inputTokens || 0) + (b.outputTokens || 0)) * BYTES_PER_TOK + (b.attachmentBytes || 0) * BASE64_OVERHEAD));
      [0, 0.5, 1].forEach((r) => {
        const y = padT + ch * (1 - r);
        parts.push('<line x1="' + padL + '" y1="' + y.toFixed(1) + '" x2="' + (W-padR) + '" y2="' + y.toFixed(1) + '" stroke="var(--tm-border-soft)" stroke-width="0.9"/>');
        parts.push('<text x="' + (padL-6) + '" y="' + (y+4).toFixed(1) + '" text-anchor="end" class="tm-svg-muted">' + esc(fmtBytesApprox(maxB * r).replace('~ ', '')) + '</text>');
      });
      parts.push('<text x="' + padL + '" y="14" class="tm-svg-muted">Hourly payload estimate (text + base64 attachments)</text>');
      buckets.forEach((b, i) => {
        const cx = padL + i * slot + slot / 2, x = cx - bw / 2, sel = b.hourKey === selKey;
        const tx = (b.inputTokens || 0) * BYTES_PER_TOK, rx = (b.outputTokens || 0) * BYTES_PER_TOK, att = (b.attachmentBytes || 0) * BASE64_OVERHEAD;
        const txH = (tx / maxB) * ch, rxH = (rx / maxB) * ch, atH = (att / maxB) * ch;
        const yT = padT + ch - txH, yR = yT - rxH, yA = yR - atH;
        parts.push('<g class="tm-svg-hour" data-hour="' + esc(b.hourKey) + '"><rect class="tm-hour-hit" x="' + (cx - slot/2 + 1).toFixed(1) + '" y="' + (padT-4) + '" width="' + (slot-2).toFixed(1) + '" height="' + (ch+22) + '" rx="4" fill="' + (sel ? 'rgba(55,148,255,.14)' : 'transparent') + '" stroke="' + (sel ? 'var(--tm-blue)' : 'none') + '" stroke-width="1.2"/>');
        if (tx > 0) parts.push('<rect x="' + x.toFixed(1) + '" y="' + yT.toFixed(1) + '" width="' + bw.toFixed(1) + '" height="' + Math.max(1, txH).toFixed(1) + '" fill="var(--tm-purple)"/>');
        if (rx > 0) parts.push('<rect x="' + x.toFixed(1) + '" y="' + yR.toFixed(1) + '" width="' + bw.toFixed(1) + '" height="' + Math.max(1, rxH).toFixed(1) + '" fill="var(--tm-orange)"/>');
        if (att > 0) parts.push('<rect x="' + x.toFixed(1) + '" y="' + yA.toFixed(1) + '" width="' + bw.toFixed(1) + '" height="' + Math.max(3, atH).toFixed(1) + '" fill="var(--tm-warn)"/>');
        parts.push('<text x="' + cx.toFixed(1) + '" y="' + (H-14) + '" text-anchor="middle" class="' + (sel ? 'tm-svg-txt' : 'tm-svg-muted') + '">' + esc(b.label) + '</text></g>');
        if (isGapAfterHour(buckets, i)) {
          const gx = padL + (i + 1) * slot;
          parts.push('<line x1="' + gx.toFixed(1) + '" y1="' + padT + '" x2="' + gx.toFixed(1) + '" y2="' + (padT+ch+4) + '" stroke="var(--tm-warn)" stroke-dasharray="3,3" stroke-opacity="0.6"/>');
          parts.push('<text x="' + gx.toFixed(1) + '" y="' + (H-14) + '" text-anchor="middle" fill="var(--tm-warn)" font-weight="700">//</text>');
        }
      });
    }
    parts.push('</svg>');
    return '<div class="tm-svg-box">' + parts.join('') + '</div>';
  }

  function buildTileHourlySvg(buckets, taskKey, selKey, maxScale){
    const n = Math.max(1, buckets.length);
    const padX = 4, padT = 5, padB = 4, cw = 232, ch = 43, slot = cw / n, bw = Math.max(5, slot * 0.7);
    const mx = Math.max(1000, maxScale);
    const parts = ['<svg class="tm-tile-svg" viewBox="0 0 240 52" preserveAspectRatio="none" aria-hidden="true">'];
    parts.push('<line x1="4" y1="' + (padT+ch) + '" x2="236" y2="' + (padT+ch) + '" stroke="var(--tm-border)" stroke-width="0.8"/>');
    buckets.forEach((b, i) => {
      const cx = padX + i * slot + slot / 2, x = cx - bw / 2;
      if (b.hourKey === selKey) {
        parts.push('<rect x="' + (padX + i * slot + 0.5).toFixed(1) + '" y="1" width="' + (slot - 1).toFixed(1) + '" height="50" rx="2" fill="rgba(55,148,255,.16)" stroke="var(--tm-blue)" stroke-width="0.9"/>');
      }
      const d = b.byTask && b.byTask[taskKey] ? b.byTask[taskKey] : null;
      if (!d) return;
      const infH = ((d.inferMs || 0) / mx) * ch, locH = ((d.localMs || 0) / mx) * ch;
      const yInf = padT + ch - infH, yLoc = yInf - locH;
      if (d.inferMs > 0) parts.push('<rect x="' + x.toFixed(1) + '" y="' + yInf.toFixed(1) + '" width="' + bw.toFixed(1) + '" height="' + Math.max(2, infH).toFixed(1) + '" fill="var(--tm-blue)"/>');
      if (d.localMs > 0) parts.push('<rect x="' + x.toFixed(1) + '" y="' + yLoc.toFixed(1) + '" width="' + bw.toFixed(1) + '" height="' + Math.max(2, locH).toFixed(1) + '" fill="var(--tm-green)"/>');
      if (d.failCount > 0) parts.push('<rect x="' + x.toFixed(1) + '" y="' + Math.max(2, (d.localMs > 0 ? yLoc : yInf) - 2.5).toFixed(1) + '" width="' + bw.toFixed(1) + '" height="2" fill="var(--tm-err)"/>');
    });
    parts.push('</svg>');
    return parts.join('');
  }

  function buildGitMapSvg(ctx){
    const W = 840, H = 260, rMain = 46, rChat = 108, rStage = 188;
    const wt = flowState.worktree && typeof flowState.worktree === 'object' ? flowState.worktree : null;
    const chatLabel = wt && wt.slug ? String(wt.slug) : 'session';
    const batches = ctx.batches.slice(0, 4).reverse();
    const parts = [
      '<svg class="tm-svg-resp" viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-label="Git worktree promotion map">',
      '<text x="8" y="' + (rMain+4) + '" class="tm-svg-muted" font-weight="700">main</text>',
      '<line x1="150" y1="' + rMain + '" x2="' + (W-16) + '" y2="' + rMain + '" stroke="var(--tm-border)" stroke-width="2"/>',
      '<text x="8" y="' + (rChat+4) + '" fill="var(--tm-link)" font-weight="700">' + esc(chatLabel.slice(0,18)) + '</text>',
      '<line x1="170" y1="' + rChat + '" x2="' + (W-16) + '" y2="' + rChat + '" stroke="var(--tm-blue)" stroke-width="3"/>',
      '<path d="M 155 ' + rMain + ' C 155 ' + rChat + ', 168 ' + rChat + ', 184 ' + rChat + '" fill="none" stroke="var(--tm-blue)" stroke-width="2.2"/>',
      '<text x="8" y="' + (rStage+4) + '" class="tm-svg-muted" font-weight="700">stage-b-*</text>'
    ];
    if (batches.length === 0) {
      parts.push('<text x="430" y="' + (rStage+4) + '" text-anchor="middle" class="tm-svg-muted">No integration batches yet</text>');
    } else {
      const span = (W - 220) / batches.length;
      batches.forEach((b, i) => {
        const x0 = 195 + i * span, xm = x0 + span * 0.5, x1 = x0 + span - 18;
        const col = b.status === 'PROMOTED' ? 'var(--tm-green)' : b.status === 'FAILED' ? 'var(--tm-err)' : b.status === 'DISCARDED' ? 'var(--tm-muted)' : 'var(--tm-link)';
        parts.push('<path d="M ' + x0.toFixed(1) + ' ' + rChat + ' C ' + (x0+12).toFixed(1) + ' ' + rStage + ', ' + (x0+22).toFixed(1) + ' ' + rStage + ', ' + (x0+34).toFixed(1) + ' ' + rStage + ' L ' + (x1-16).toFixed(1) + ' ' + rStage + '" fill="none" stroke="' + col + '" stroke-width="2.4"' + (b.status==='DISCARDED'?' stroke-dasharray="4,3"':'') + '/>');
        if (b.status === 'PROMOTED') {
          parts.push('<path d="M ' + (x1-16).toFixed(1) + ' ' + rStage + ' C ' + (x1-6).toFixed(1) + ' ' + rStage + ', ' + x1.toFixed(1) + ' ' + rChat + ', ' + x1.toFixed(1) + ' ' + rChat + '" fill="none" stroke="' + col + '" stroke-width="2.4"/>');
          parts.push('<circle cx="' + x1.toFixed(1) + '" cy="' + rChat + '" r="7" fill="var(--tm-green)" stroke="var(--tm-bg)" stroke-width="2"/>');
        }
        parts.push('<circle cx="' + xm.toFixed(1) + '" cy="' + rStage + '" r="6" fill="var(--tm-card)" stroke="' + col + '" stroke-width="2"/>');
        parts.push('<text x="' + xm.toFixed(1) + '" y="' + (rStage-12) + '" text-anchor="middle" fill="' + col + '" font-weight="700">' + esc(b.batchId.slice(0,10)) + '</text>');
        parts.push('<text x="' + xm.toFixed(1) + '" y="' + (rStage+22) + '" text-anchor="middle" class="tm-svg-muted">' + esc(b.status) + ' (' + (b.stagedSlugs ? b.stagedSlugs.length : 0) + 'WO)</text>');
      });
    }
    parts.push('</svg>');
    return parts.join('');
  }

  function renderPerformance(ctx, globalStatus){
    const resList = $('tmResList');
    const pane = $('tmPerfPane');
    if (!resList || !pane) return;
    const hrs = ctx.hourly;
    if (!userPinnedHour && hrs.length > 0) {
      selectedHourKey = hrs[hrs.length - 1].hourKey;
    }
    const selBucket = hrs.find((h) => h.hourKey === selectedHourKey) || (hrs.length > 0 ? hrs[hrs.length - 1] : null);
    if (selBucket) selectedHourKey = selBucket.hourKey;
    const tot = ctx.totals || { spanCount:0, totalDurationMs:0, inputTokens:0, cachedTokens:0, outputTokens:0, totalTokens:0, costJpy:0 };
    const rawAttBytes = ctx.attachments.reduce((a, x) => a + (Number(x.sizeBytes) || 0), 0);
    const wireTx = tot.inputTokens * BYTES_PER_TOK + rawAttBytes * BASE64_OVERHEAD;
    const wireRx = tot.outputTokens * BYTES_PER_TOK;
    const cacheSaved = tot.cachedTokens * BYTES_PER_TOK;

    const cards = [
      { id:'proctime', title:'Process Time', sub:'Cumulative ' + fmtDur(tot.totalDurationMs), cls:'', svg:miniBarsSvg(hrs.map((h) => (h.inferMs||0)+(h.localMs||0)), 'var(--tm-blue)') },
      { id:'tokens', title:'Tokens', sub:'Total ' + fmtTok(tot.totalTokens) + ' · ' + cachePct(tot.inputTokens, tot.cachedTokens) + '%', cls:'', svg:miniBarsSvg(hrs.map((h) => (h.inputTokens||0)+(h.cachedTokens||0)+(h.outputTokens||0)), 'var(--tm-purple)') },
      { id:'git', title:'Git', sub:globalStatus.kind==='ok'?'Ready to merge to main ✓':'Review / Hold', cls:globalStatus.kind==='ok'?'is-ok':(globalStatus.kind==='error'?'is-error':'is-active'), svg:miniBarsSvg(ctx.batches.map((b) => (b.stagedSlugs||[]).length||1), 'var(--tm-green)') },
      { id:'netio', title:'Network I/O', sub:fmtBytesApprox(wireTx + wireRx) + (rawAttBytes>0?' · Attachments'+fmtBytesExact(rawAttBytes):''), cls:'', svg:miniBarsSvg(hrs.map((h) => ((h.inputTokens||0)+(h.outputTokens||0))*BYTES_PER_TOK+(h.attachmentBytes||0)*BASE64_OVERHEAD), 'var(--tm-orange)') }
    ];
    resList.innerHTML = cards.map((c) => '<button type="button" class="tm-res-btn' + (perfRes === c.id ? ' is-active' : '') + '" data-res="' + c.id + '">' + c.svg + '<span class="tm-res-meta"><span class="tm-res-title">' + esc(c.title) + '</span><span class="tm-res-sub ' + c.cls + '">' + esc(c.sub) + '</span></span></button>').join('');

    if (perfRes === 'proctime') {
      const head = '<div class="tm-card-head"><div><h2 class="tm-card-title">Process Time</h2><span class="tm-card-sub">Total runtime (inference + local across parallel runs) · Runs per hour</span></div><div class="tm-seg"><button type="button" class="tm-seg-btn' + (ptMode==='tiles'?' is-active':'') + '" data-ptmode="tiles">Tiles</button><button type="button" class="tm-seg-btn' + (ptMode==='timeline'?' is-active':'') + '" data-ptmode="timeline">Timeline</button></div></div>';
      if (ptMode === 'timeline') {
        const rows = ctx.tasks.map((t) => '<tr><td><code>' + esc(t.workOrderId) + '</code></td><td>' + esc(t.currentActor + ':' + t.currentStage) + '</td><td>' + esc(t.status) + '</td><td class="num">' + esc(fmtDur(t.totalDurationMs)) + '</td><td class="num">' + esc(fmtCost(t.costJpy)) + '</td></tr>').join('');
        pane.innerHTML = head + '<div class="swarm-table-wrap"><table class="swarm-table"><thead><tr><th>Task</th><th>Current position</th><th>Status</th><th class="num">Total time</th><th class="num">Cost</th></tr></thead><tbody>' + rows + '</tbody></table></div>';
      } else {
        const stageRank = (item, task) => {
          const st = item ? String(item.stage || '') : (task ? String(task.status || '') : '');
          const live = getLiveInfoForSlug(item ? item.slug : (task ? task.workOrderId : ''), item, ctx.holders).isLive;
          if (!live && (st === 'VERIFY_FAILED' || st === 'BLOCKED' || st === 'FAILED' || st === 'HALTED')) return 0;
          if (live) return 1;
          if (st === 'STAGED' || st === 'AWAITING_MERGE_APPROVAL') return 2;
          if (st === 'MERGED' || st === 'PASSED') return 3;
          return 4;
        };
        const slugSet = new Set();
        const combined = [];
        ctx.items.forEach((it) => { if (it && it.slug && !slugSet.has(it.slug)) { slugSet.add(it.slug); combined.push({ slug: it.slug, item: it, task: ctx.tasks.find((t) => t.workOrderId === it.slug) || null }); } });
        ctx.tasks.forEach((t) => { if (t && t.workOrderId && t.workOrderId !== 'repo-main' && !slugSet.has(t.workOrderId)) { slugSet.add(t.workOrderId); combined.push({ slug: t.workOrderId, item: null, task: t }); } });
        combined.sort((a, b) => stageRank(a.item, a.task) - stageRank(b.item, b.task) || ((b.task && b.task.totalDurationMs || 0) - (a.task && a.task.totalDurationMs || 0)));

        const globalMax = Math.max(1000, ...hrs.flatMap((h) => Object.values(h.byTask || {}).map((d) => (d.inferMs || 0) + (d.localMs || 0))));
        let topName = '', topMs = 0;
        if (selBucket && selBucket.byTask) {
          Object.entries(selBucket.byTask).forEach(([k, v]) => {
            const sum = (v.inferMs || 0) + (v.localMs || 0);
            if (sum > topMs) { topMs = sum; topName = k; }
          });
        }
        const selTotMs = selBucket ? (selBucket.inferMs || 0) + (selBucket.localMs || 0) : 0;
        const cmpHtml = selBucket ? '<div class="tm-compare-box"><div><strong>Selected hour ' + esc(selBucket.hourKey) + '</strong> · Total ' + fmtDur(selTotMs) + ' (inference ' + fmtDur(selBucket.inferMs) + ' / local ' + fmtDur(selBucket.localMs) + ') · Runs ' + selBucket.spans + '/h · Failures ' + selBucket.failCount + '</div>' + (topName ? '<div class="tm-c-muted">Top consumer: <code>' + esc(topName) + '</code> <strong class="tm-c-blue">' + fmtDur(topMs) + '</strong> (approx. share of hourly total: ' + Math.round((topMs / Math.max(1, selTotMs)) * 100) + '%)</div>' : '') + '</div>' : '';

        const tilesHtml = combined.map((entry) => {
          const item = entry.item, task = entry.task, slug = entry.slug;
          const live = getLiveInfoForSlug(slug, item, ctx.holders);
          const meta = item ? getOrchStageMeta(item.stage) : { label: task ? task.status : 'Waiting', cls: task && (task.status==='FAILED'||task.status==='HALTED')?'is-error':task&&task.status==='PASSED'?'is-done':'is-queued', group: task && (task.status==='FAILED'||task.status==='HALTED')?'error':'done' };
          const disp = live.isLive ? { label: live.activeLabel, cls: 'is-active', group: 'active' } : meta;
          const tileCls = disp.group === 'error' ? 'is-error' : disp.group === 'active' ? 'is-active' : disp.group === 'cancelled' ? 'is-muted' : '';
          const localMax = Math.max(1000, ...hrs.map((h) => { const d = h.byTask && h.byTask[slug]; return d ? (d.inferMs || 0) + (d.localMs || 0) : 0; }));
          const selD = selBucket && selBucket.byTask ? selBucket.byTask[slug] : null;
          const selDur = selD ? (selD.inferMs || 0) + (selD.localMs || 0) : 0;
          const stageVec = computeTileStageVec(item, task, live, disp);
          return '<div class="tm-tile ' + tileCls + (selectedTileId === slug ? ' is-selected' : '') + '" data-tile-slug="' + esc(slug) + '">' +
            '<div class="tm-tile-head"><span class="tm-tile-name"><span class="orch-dot ' + disp.cls + '"></span>' + esc(slug) + '</span><span class="orch-stage-pill ' + disp.cls + '">' + esc(disp.label) + '</span></div>' +
            buildTileHourlySvg(hrs, slug, selectedHourKey, tileYAxis === 'shared' ? globalMax : localMax) +
            '<div class="tm-stage-strip">' + STAGE_LABELS.map((lbl, idx) => '<div class="tm-stage-seg"><span class="tm-stage-bar is-' + stageVec[idx] + '"></span><span>' + lbl + '</span></div>').join('') + '</div>' +
            '<div class="tm-tile-foot"><span class="mono">' + fmtDur(task ? task.totalDurationMs : 0) + ' · ' + fmtCost(task ? task.costJpy : 0) + '</span><span class="mono">' + (selDur > 0 ? esc(selBucket.label + ': ' + fmtDur(selDur)) : (task ? task.spanCount + '' : '')) + '</span></div>' +
          '</div>';
        }).join('');

        const barTools = '<div class="tm-toolbar"><span class="tm-card-sub">Pin issues first · ' + (tileYAxis === 'shared' ? 'Shared scale (max ' + fmtDur(globalMax) + ')' : 'Separate scales') + '</span><div class="tm-seg"><button type="button" class="tm-seg-btn' + (tileYAxis==='shared'?' is-active':'') + '" data-ty="shared">Shared scale</button><button type="button" class="tm-seg-btn' + (tileYAxis==='auto'?' is-active':'') + '" data-ty="auto">Separate scales</button></div></div>';
        pane.innerHTML = head + buildHourlyChartSvg(hrs, 'proctime', selectedHourKey) + cmpHtml + barTools + '<div class="tm-tile-grid">' + tilesHtml + '</div>';
      }
    } else if (perfRes === 'tokens') {
      const ch = cachePct(tot.inputTokens, tot.cachedTokens);
      const metricOf = (t) => tokSort === 'tokens' ? (t.totalTokens || 0) : tokSort === 'uncached' ? (t.inputTokens || 0) : tokSort === 'cost' ? (t.costJpy || 0) : (t.costJpy || 0) * (ctx.telemetry && ctx.telemetry.taskInteractions && ctx.telemetry.taskInteractions[t.workOrderId] && ctx.telemetry.taskInteractions[t.workOrderId].reworkCount > 0 ? 0.5 : 0);
      const fmtM = (v) => (tokSort === 'tokens' || tokSort === 'uncached') ? fmtTok(v) : fmtCost(v);
      const ranked = [...ctx.tasks].filter((t) => metricOf(t) > 0).sort((a, b) => metricOf(b) - metricOf(a));
      const maxM = Math.max(1, ...ranked.map(metricOf));
      pane.innerHTML = '<div class="tm-card-head"><div><h2 class="tm-card-title">Tokens</h2><span class="tm-card-sub">Total ' + fmtTok(tot.totalTokens) + ' tok · Prompt Cache ' + ch + '%</span></div><span class="mono"><strong>' + fmtCost(tot.costJpy) + '</strong></span></div>' +
        buildHourlyChartSvg(hrs, 'tokens', selectedHourKey) +
        '<div class="tm-kpi-grid"><div class="tm-kpi-card"><span class="tm-kpi-k">Prompt Cache</span><span class="tm-kpi-v tm-c-ok">' + fmtTok(tot.cachedTokens) + '</span><span class="tm-kpi-sub">Hit rate ' + ch + '%</span></div><div class="tm-kpi-card"><span class="tm-kpi-k">Uncached input</span><span class="tm-kpi-v tm-c-purple">' + fmtTok(tot.inputTokens) + '</span></div><div class="tm-kpi-card"><span class="tm-kpi-k">Output</span><span class="tm-kpi-v">' + fmtTok(tot.outputTokens) + '</span></div><div class="tm-kpi-card"><span class="tm-kpi-k">Q (Evaluator) Cache</span><span class="tm-kpi-v tm-c-muted">0% allowed</span><span class="tm-kpi-sub">Isolated review</span></div></div>' +
        '<div class="tm-toolbar"><span class="swarm-table-caption">Usage by task</span><div class="tm-seg">' + [['tokens','Total tokens'],['uncached','Uncached input'],['cost','Amount'],['rework','Est. rework']].map(([k,l]) => '<button type="button" class="tm-seg-btn' + (tokSort===k?' is-active':'') + '" data-toksort="' + k + '">' + l + '</button>').join('') + '</div></div>' +
        '<div class="tm-rank-list">' + (ranked.map((t) => { const v = metricOf(t); const pct = Math.max(3, Math.round((v / maxM) * 100)); return '<div class="tm-rank-row"><code class="orch-item-slug">' + esc(t.workOrderId) + '</code><svg class="tm-rank-svg" viewBox="0 0 100 10" preserveAspectRatio="none"><rect x="0" y="0" width="' + pct + '" height="10" rx="3" fill="var(--tm-purple)"/></svg><span class="mono tm-c-muted"> ' + (t.spanCount||0) + '</span><span class="mono"><strong>' + esc(fmtM(v)) + '</strong></span></div>'; }).join('') || '<div class="swarm-log-empty">No data</div>') + '</div>';
    } else if (perfRes === 'git') {
      const heroCls = globalStatus.kind === 'error' ? 'is-error' : globalStatus.kind === 'active' ? 'is-active' : 'is-ok';
      const batchCards = ctx.batches.map((b) => {
        const cls = b.status === 'PROMOTED' ? 'is-done' : b.status === 'FAILED' ? 'is-error' : 'is-active';
        const countLabel = b.status === 'COLLECTING' && (b.stagedSlugs ? b.stagedSlugs.length : 0) > 0
          ? 'Merged sequentially ' + b.stagedSlugs.length + ' WO · Awaiting deferred integration'
          : 'Target ' + (b.stagedSlugs ? b.stagedSlugs.length : 0) + ' WO';
        return '<div class="tm-batch-card"><div class="tm-tile-head"><code>' + esc(b.batchId) + '</code><span class="orch-stage-pill ' + cls + '">' + esc(b.status) + '</span></div><div class="tm-c-muted">' + countLabel + ' · Attempt ' + b.triageAttempts + '</div>' + (b.failureReason ? '<div class="tm-c-err">' + esc(b.failureReason) + '</div>' : '') + '</div>';
      }).join('');
      pane.innerHTML = '<div class="tm-git-hero ' + heroCls + '"><div><div class="tm-card-title">Merge to main: ' + esc(globalStatus.title) + '</div><div class="tm-card-sub">' + esc(globalStatus.reason) + '</div></div>' + (globalStatus.kind==='error'?'<button type="button" class="btn btn-danger" data-goto-nav="topo">Review failed gates</button>':'') + '</div>' +
        '<div class="tm-svg-box">' + buildGitMapSvg(ctx) + '</div>' +
        (batchCards ? '<div class="tm-batch-grid">' + batchCards + '</div>' : '');
    } else {
      const attCards = ctx.attachments.map((a) => '<div class="tm-attach-card"><div class="tm-tile-head"><code>' + esc(a.id) + '</code><span class="tm-c-warn">Measured ' + esc(fmtBytesExact(a.sizeBytes)) + '</span></div><div class="tm-c-muted">' + esc(a.mediaType) + ' · base64 estimate ' + esc(fmtBytesApprox(a.sizeBytes * BASE64_OVERHEAD)) + ' · ' + esc(fmtClock(a.createdAt)) + '</div></div>').join('');
      pane.innerHTML = '<div class="tm-card-head"><div><h2 class="tm-card-title">Network I/O (estimated payload + measured attachments)</h2><span class="tm-card-sub">Estimated text size uses ~3.5 bytes/token. Only original file sizes are measured (session_attachments).</span></div><span class="mono tm-c-purple">' + esc(fmtBytesApprox(wireTx + wireRx)) + '</span></div>' +
        '<div class="tm-kpi-grid">' +
          '<div class="tm-kpi-card"><span class="tm-kpi-k">Estimated TX</span><span class="tm-kpi-v tm-c-purple">' + esc(fmtBytesApprox(wireTx)) + '</span><span class="tm-kpi-sub">Uncached + attachments</span></div>' +
          '<div class="tm-kpi-card"><span class="tm-kpi-k">Estimated RX</span><span class="tm-kpi-v">' + esc(fmtBytesApprox(wireRx)) + '</span><span class="tm-kpi-sub">Output ' + fmtTok(tot.outputTokens) + '</span></div>' +
          '<div class="tm-kpi-card' + (rawAttBytes>0?' is-warn':'') + '"><span class="tm-kpi-k">Measured source files</span><span class="tm-kpi-v' + (rawAttBytes>0?' tm-c-warn':'') + '">' + esc(fmtBytesExact(rawAttBytes)) + '</span><span class="tm-kpi-sub">' + ctx.attachments.length + ' / base64 ' + esc(fmtBytesApprox(rawAttBytes * BASE64_OVERHEAD)) + '</span></div>' +
          '<div class="tm-kpi-card"><span class="tm-kpi-k">Text equivalent of cached input</span><span class="tm-kpi-v tm-c-ok">' + esc(fmtBytesApprox(cacheSaved)) + '</span><span class="tm-kpi-sub">Actual transfer savings have not been measured.</span></div>' +
        '</div>' +
        buildHourlyChartSvg(hrs, 'netio', selectedHourKey) +
        (attCards ? '<div class="tm-attach-grid">' + attCards + '</div><div class="tm-note-box"><strong class="tm-c-warn">Estimate only:</strong> Convert large PNGs to WebP, resize them, or detach resolved images to reduce repeated transfers.</div>' : '<div class="tm-note-box">No attachments in this session.</div>');
    }
  }

  function renderRoles(ctx){
    const wrap = $('tmRolesWrap'); if (!wrap) return;
    const rows = ctx.actorSummaries;
    const maxDur = Math.max(1, ...rows.map((r) => Number(r.totalDurationMs) || 0));
    const maxCost = Math.max(1, ...rows.map((r) => Number(r.costJpy) || 0));
    const body = rows.map((r) => {
      const m = ACTOR_META[r.actor] || { name: r.actor, short: r.actor };
      const ch = cachePct(r.inputTokens, r.cachedTokens);
      const isQ = r.actor === 'Q';
      return '<tr><td><strong>' + esc(r.actor) + ': ' + esc(m.name) + '</strong></td><td class="num tm-load-' + loadLevel(r.totalDurationMs, maxDur) + '">' + esc(fmtDur(r.totalDurationMs)) + '</td><td class="num' + (r.inputTokens===0||isQ?' tm-c-muted':(ch>=70?' tm-c-ok':' tm-c-warn')) + '">' + (r.inputTokens===0?'-':(isQ?ch+'% (by design)':ch+'%')) + '</td><td class="num">' + esc(r.inputTokens===0?'-':fmtBytesApprox((r.inputTokens+r.outputTokens)*BYTES_PER_TOK)) + '</td><td class="num tm-load-' + loadLevel(r.costJpy, maxCost) + '"><strong>' + esc(fmtCost(r.costJpy)) + '</strong></td></tr>';
    }).join('');
    wrap.innerHTML = '<div class="tm-card-head"><h2 class="tm-card-title">By role (user equivalent)</h2><span class="tm-card-sub">A 0% cache rate for Q is expected for independent blind reviews.</span></div><div class="swarm-table-wrap"><table class="swarm-table"><thead><tr><th>Role</th><th class="num">Process Time</th><th class="num">Cache rate</th><th class="num">Estimated I/O</th><th class="num">Cost</th></tr></thead><tbody>' + (body || '<tr><td colspan="5" class="swarm-log-empty">No data</td></tr>') + '</tbody></table></div>';
  }

  function renderHistory(ctx){
    const wrap = $('tmHistWrap'); if (!wrap) return;
    const cards = ctx.batches.map((b) => {
      const cls = b.status === 'PROMOTED' ? 'is-done' : b.status === 'FAILED' ? 'is-error' : 'is-active';
      const countLabel = b.status === 'COLLECTING' && (b.stagedSlugs ? b.stagedSlugs.length : 0) > 0
        ? 'Merged sequentially ' + b.stagedSlugs.length + ' WO · Awaiting deferred integration'
        : 'Staging scope ' + (b.stagedSlugs ? b.stagedSlugs.length : 0) + ' WO';
      return '<div class="tm-batch-card"><div class="tm-tile-head"><code>' + esc(b.batchId) + '</code><span class="orch-stage-pill ' + cls + '">' + esc(b.status) + '</span></div><div class="tm-c-muted">' + countLabel + ' · Triage ' + b.triageAttempts + '</div>' + (b.failureReason ? '<div class="tm-c-err">' + esc(b.failureReason) + '</div>' : '') + '</div>';
    }).join('');
    wrap.innerHTML = '<div class="tm-card-head"><h2 class="tm-card-title">Integration batch history</h2><span class="tm-card-sub">' + ctx.batches.length + '</span></div>' + (cards ? '<div class="tm-batch-grid">' + cards + '</div>' : '<div class="swarm-log-empty">No integration batches yet.</div>');
  }

  function buildSwarmLogInnerHtml(ctx){
    const allEvents = ctx.events;
    if (allEvents.length === 0) return { hidden: true, countText: '', html: '' };
    const decisionEvents = allEvents.filter((ev) => ev && ev.category === 'decision');
    const filteredEvents = swarmLogFilter === 'decision' ? decisionEvents : swarmLogFilter === 'log' ? allEvents.filter((ev) => ev && ev.category === 'log') : allEvents;
    const countText = 'Decisions ' + decisionEvents.length + ' of ' + allEvents.length + '';
    const actorCls = (a) => { const k = String(a||'').toLowerCase(); return k==='h'?'is-h':k==='o'?'is-o':k==='q'?'is-q':k==='a'?'is-a':''; };
    const sevCls = (ev) => ev && ev.severity==='error'?'is-failed':ev&&ev.severity==='warn'?'is-blocked':ev&&ev.severity==='success'?'is-passed':'';
    let html = '';
    if (filteredEvents.length === 0 && swarmLogExpanded) {
      html = '<div class="swarm-log-empty">No matching logs yet.</div>';
    } else {
      const sourceList = filteredEvents.length > 0 ? filteredEvents : allEvents;
      const visibleList = swarmLogExpanded ? sourceList.slice().reverse() : [sourceList[sourceList.length - 1]];
      const extraCount = Math.max(0, sourceList.length - 1);
      const rows = visibleList.map((ev) => {
        const sev = ev && ev.severity ? String(ev.severity) : 'info';
        const itemCls = ['swarm-log-item', !swarmLogExpanded?'is-compact-preview':'', ev&&ev.category==='decision'?'is-decision':'', sev==='warn'?'is-warn':sev==='error'?'is-error':sev==='success'?'is-success':''].filter(Boolean).join(' ');
        const morePill = !swarmLogExpanded ? '<span class="swarm-log-more-pill">' + (extraCount>0?('+'+extraCount+' ▾'):'Details ▾') + '</span>' : '';
        const durHtml = ev && typeof ev.durationMs === 'number' && Number.isFinite(ev.durationMs) ? '<span class="swarm-log-dur">' + esc(fmtDur(ev.durationMs)) + '</span>' : '';
        const detailHtml = swarmLogExpanded && ev && ev.detail ? '<div class="swarm-log-detail">' + esc(ev.detail) + '</div>' : '';
        return '<li class="' + itemCls + '" data-log-category="' + esc(ev&&ev.category?ev.category:'log') + '"><span class="swarm-log-time">' + esc(fmtClock(ev&&ev.timestamp)) + '</span><span class="swarm-log-actor ' + actorCls(ev&&ev.actor) + '">' + esc(ev&&ev.actor?ev.actor:'O') + '</span><div class="swarm-log-main"><div class="swarm-log-head"><span class="swarm-log-title">' + esc(ev&&ev.title||'') + '</span>' + (ev&&ev.workOrderId?'<span class="swarm-log-wo">'+esc(ev.workOrderId)+'</span>':'') + (ev&&ev.status?'<span class="swarm-status-pill '+sevCls(ev)+'">'+esc(ev.status)+'</span>':'') + durHtml + '</div>' + detailHtml + '</div>' + morePill + '</li>';
      }).join('');
      html = '<ul class="swarm-log-list">' + rows + '</ul>';
    }
    return { hidden: false, countText, html };
  }

  function syncSwarmTableOverflow(){
    const shell = $('swarmTableShell'), wrap = $('swarmTableWrap'), hint = $('swarmTableScrollHint');
    if (!shell || !wrap) return;
    const maxScroll = Math.max(0, (wrap.scrollWidth || 0) - (wrap.clientWidth || 0));
    if (shell.classList) {
      if (maxScroll > 2 && (wrap.scrollLeft || 0) > 2) shell.classList.add('has-overflow-left'); else shell.classList.remove('has-overflow-left');
      if (maxScroll > 2 && (wrap.scrollLeft || 0) < maxScroll - 2) shell.classList.add('has-overflow-right'); else shell.classList.remove('has-overflow-right');
    }
    if (hint) hint.hidden = maxScroll <= 2;
  }

  function applyActiveNav(){
    const aside = $('tmNavAside');
    if (aside && aside.classList) {
      if (navExpanded) aside.classList.add('is-expanded'); else aside.classList.remove('is-expanded');
    }
    const navBtns = qAll($('tmNavRail'), 'button[data-nav]');
    for (let i = 0; i < navBtns.length; i += 1) {
      const act = navBtns[i].getAttribute('data-nav') === activeNav;
      if (act) navBtns[i].classList.add('is-active'); else navBtns[i].classList.remove('is-active');
      navBtns[i].setAttribute('aria-selected', act ? 'true' : 'false');
    }
    const panels = { topo: $('panelTopo'), proc: $('panelProc'), perf: $('panelPerf'), roles: $('panelRoles'), hist: $('panelHist'), details: $('panelDetails') };
    Object.keys(panels).forEach((k) => { if (panels[k]) panels[k].hidden = k !== activeNav; });
    const heading = $('flowHeading');
    if (heading) {
      const names = { topo:'Execution flow — Topology', proc:'Execution flow — Processes', perf:'Execution flow — Performance', roles:'Execution flow — Roles', hist:'Execution flow — History', details:'Execution flow — Details' };
      heading.textContent = names[activeNav] || 'Execution flow';
    }
    const tfBtns = qAll($('tmTfSeg'), 'button[data-tf]');
    for (let i = 0; i < tfBtns.length; i += 1) {
      const act = tfBtns[i].getAttribute('data-tf') === tfMode;
      if (act) tfBtns[i].classList.add('is-active'); else tfBtns[i].classList.remove('is-active');
      tfBtns[i].setAttribute('aria-selected', act ? 'true' : 'false');
    }
  }

  function openCommentBox(anchor){
    activeCommentAnchor = anchor;
    const box = $('flowCommentBox'), tag = $('flowCommentTag'), qEl = $('flowCommentQuote'), inp = $('flowCommentInput');
    if (tag) tag.textContent = '💬 ' + (anchor.label || 'Execution flow');
    if (qEl) { qEl.hidden = !anchor.quote; qEl.textContent = anchor.quote || ''; }
    if (box) box.hidden = false;
    if (inp) { inp.value = ''; if (typeof inp.focus === 'function') inp.focus(); }
  }
  function closeCommentBox(){
    activeCommentAnchor = null;
    const box = $('flowCommentBox'), inp = $('flowCommentInput');
    if (box) box.hidden = true;
    if (inp) inp.value = '';
  }
  function sendCommentFromBox(){
    if (!activeCommentAnchor) return;
    const inp = $('flowCommentInput');
    const comment = inp ? String(inp.value || '').trim() : '';
    if (!comment) return;
    const anchor = Object.assign({}, activeCommentAnchor, {
      id: 'fc_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 6),
      comment
    });
    const text = (anchor.quote ? '> [' + (anchor.taskSlug ? anchor.taskSlug + ' · ' : '') + anchor.label + '] ' + anchor.quote + '\\n\\n' : '') + comment;
    vscode.postMessage({ type: 'flowComment', text, commentAnchors: [anchor] });
    closeCommentBox();
  }

  function render(){
    const ctx = resolveScopedContext();
    const hasVisible = ctx.items.length > 0 || ctx.holders.length > 0 || ctx.tasks.length > 0 || ctx.procs.length > 0 || ctx.events.length > 0 || Boolean(ctx.lastError);
    const globalStatus = deriveGlobalStatus(ctx);

    const chatTitleEl = $('flowChatTitle');
    if (chatTitleEl) {
      const t = String(flowState.sessionTitle || '').trim();
      chatTitleEl.hidden = !t; chatTitleEl.textContent = t;
    }
    const footTitle = $('tmNavFootTitle'); if (footTitle) footTitle.textContent = String(flowState.sessionTitle || 'Crucible');
    const footMeta = $('tmNavFootMeta'); if (footMeta) footMeta.textContent = ctx.totals ? (ctx.totals.spanCount + ' spans') : 'Waiting';

    const wtChipEl = $('flowWtChip');
    if (wtChipEl) {
      const wt = flowState.worktree && typeof flowState.worktree === 'object' ? flowState.worktree : null;
      const wtSlug = wt && typeof wt.slug === 'string' ? wt.slug.trim() : '';
      wtChipEl.hidden = !wtSlug;
      wtChipEl.textContent = wtSlug;
      if (wtChipEl.setAttribute) wtChipEl.setAttribute('title', wt && typeof wt.branchName === 'string' && wt.branchName.trim() ? wt.branchName.trim() : wtSlug);
    }

    const dotEl = $('swarmDot');
    if (dotEl) dotEl.className = 'orch-dot ' + (globalStatus.kind === 'active' ? 'is-active' : globalStatus.kind === 'error' ? 'is-error' : globalStatus.kind === 'warn' ? 'is-waiting' : hasVisible ? 'is-done' : 'is-queued');

    const chipEl = $('swarmBallChip');
    if (chipEl) {
      if (ctx.holders.length > 0) {
        const first = ctx.holders[0];
        chipEl.hidden = false; chipEl.className = 'swarm-ball-chip is-active';
        chipEl.textContent = 'Owner: ' + (first.actor || '') + ':' + (first.stage || '') + ' (' + (first.workOrderId || '') + ')' + (ctx.holders.length > 1 ? ' +' + (ctx.holders.length - 1) + ' more' : '');
      } else if (ctx.totals && ctx.tasks.length > 0) {
        chipEl.hidden = false; chipEl.className = 'swarm-ball-chip';
        chipEl.textContent = 'Total ' + ctx.tasks.length + ' tasks · ' + (ctx.totals.spanCount || 0) + ' · ' + fmtDur(ctx.totals.totalDurationMs) + ' · ' + fmtTok(ctx.totals.totalTokens) + ' tok · ' + fmtCost(ctx.totals.costJpy);
      } else if (ctx.items.length > 0) {
        chipEl.hidden = false; chipEl.className = 'swarm-ball-chip';
        chipEl.textContent = 'Queue ' + ctx.items.length + '';
      } else {
        chipEl.hidden = true; chipEl.textContent = '';
      }
    }

    const bannerEl = $('orchQueueBanner');
    if (bannerEl) {
      if (ctx.lastError) { bannerEl.hidden = false; bannerEl.className = 'orch-queue-banner is-error'; bannerEl.textContent = ctx.lastError; }
      else if (!ctx.queueEnabled && ctx.items.length > 0) { bannerEl.hidden = false; bannerEl.className = 'orch-queue-banner'; bannerEl.textContent = 'Auto-run off'; }
      else { bannerEl.hidden = true; bannerEl.textContent = ''; }
    }

    const decBanner = $('flowDecisionBanner');
    if (decBanner) {
      if (!hasVisible) {
        decBanner.hidden = true; decBanner.innerHTML = '';
      } else {
        decBanner.hidden = false;
        decBanner.className = 'tm-banner is-' + globalStatus.kind;
        const btns = [];
        if (globalStatus.kind === 'error') {
          btns.push('<button type="button" class="btn" data-bn-jump="topo">Review failures</button>');
          if (globalStatus.canApprove && globalStatus.actionSlug) btns.push('<button type="button" class="btn btn-danger" data-orch-action="approve" data-orch-slug="' + esc(globalStatus.actionSlug) + '">Review approval request</button>');
          else if (globalStatus.actionSlug) btns.push('<button type="button" class="btn btn-danger" data-orch-action="retry" data-orch-slug="' + esc(globalStatus.actionSlug) + '">Run again</button>');
        } else if (globalStatus.kind === 'active') {
          btns.push('<button type="button" class="btn" data-bn-jump="topo">View active path</button>');
        } else {
          btns.push('<button type="button" class="btn" data-bn-jump="git">Inspect Git layout</button>');
        }
        decBanner.innerHTML = '<div class="tm-banner-main"><div class="tm-banner-head"><span class="orch-dot ' + (globalStatus.kind==='active'?'is-active live-dot':globalStatus.kind==='error'?'is-error':globalStatus.kind==='warn'?'is-waiting':'is-done') + '"></span><span class="tm-banner-title">' + esc(globalStatus.title) + '</span>' + (globalStatus.target ? '<code>' + esc(globalStatus.target) + '</code>' : '') + '<span>' + esc(globalStatus.reason) + '</span></div><div class="tm-banner-sub">' + esc(globalStatus.sub) + '</div></div><div class="tm-banner-actions">' + btns.join('') + '</div>';
      }
    }

    const emptyEl = $('flowEmpty'), bodyEl = $('swarmBody');
    if (emptyEl) emptyEl.hidden = hasVisible;
    if (bodyEl) bodyEl.hidden = !hasVisible;
    if (!hasVisible) {
      const fb = $('swarmFlowBoard');
      if (fb) { fb.hidden = true; fb.innerHTML = ''; lastFlowBoardHtml = ''; }
      applyActiveNav();
      return;
    }

    applyActiveNav();

    // Diff-guarded Topology render
    const flowBoard = $('swarmFlowBoard');
    if (flowBoard) {
      const nextFlowHtml = buildSwarmFlowBoardInnerHtml(ctx, globalStatus);
      if (!nextFlowHtml) {
        flowBoard.hidden = true;
        if (lastFlowBoardHtml !== '') { flowBoard.innerHTML = ''; lastFlowBoardHtml = ''; }
      } else {
        flowBoard.hidden = false;
        if (nextFlowHtml !== lastFlowBoardHtml) {
          flowBoard.innerHTML = nextFlowHtml;
          lastFlowBoardHtml = nextFlowHtml;
          syncSpinnerPhase(flowBoard);
        }
      }
    }
    const loopWrap = $('tmLoopCardsWrap');
    if (loopWrap) loopWrap.innerHTML = buildFourLoopCardsHtml(ctx);

    // Process table
    const tableWrap = $('swarmTableWrap'), toolbarEl = $('swarmTableToolbar'), segEl = $('swarmGroupSeg');
    if (tableWrap) {
      const tblRes = buildSwarmTableInnerHtml(ctx);
      if (toolbarEl) toolbarEl.hidden = !tblRes.hasToolbar;
      const gBtns = qAll(segEl, 'button[data-swarm-group]');
      for (let i = 0; i < gBtns.length; i += 1) {
        const act = gBtns[i].getAttribute('data-swarm-group') === swarmTableGroupMode;
        if (act) gBtns[i].classList.add('is-active'); else gBtns[i].classList.remove('is-active');
        gBtns[i].setAttribute('aria-selected', act ? 'true' : 'false');
      }
      tableWrap.hidden = !tblRes.html;
      tableWrap.innerHTML = tblRes.html;
      syncSwarmTableOverflow();
      if (typeof requestAnimationFrame === 'function') requestAnimationFrame(syncSwarmTableOverflow);
    }

    // Performance tab
    renderPerformance(ctx, globalStatus);

    // Sub-stage breakdown
    const subSec = $('swarmSubStageSection'), subWrap = $('swarmSubStageWrap'), subCount = $('swarmSubStageCount'), subBtn = $('swarmSubStageToggleBtn'), subIcon = $('swarmSubStageToggleIcon');
    if (subSec && subWrap) {
      const subList = ctx.telemetry && Array.isArray(ctx.telemetry.subStageSummary) ? ctx.telemetry.subStageSummary : [];
      if (subList.length === 0) {
        subSec.hidden = true; subWrap.innerHTML = '';
      } else {
        const lbl = (st) => st==='agy_boot'?'Startup':st==='context_pack'?'Context generation':st==='investigate_plan'?'Research & planning':st==='implement_edit'?'Editing code':st==='self_check'?'Worker checks':st==='review_blackbox_gen'?'Generate black-box tests':st==='review_blackbox_exec'?'Run black-box tests':st==='review_audit'?'Audit':String(st||'');
        subSec.hidden = false; subWrap.hidden = !swarmSubStageExpanded;
        if (subBtn) subBtn.setAttribute('aria-expanded', swarmSubStageExpanded ? 'true' : 'false');
        if (subIcon) subIcon.textContent = swarmSubStageExpanded ? '▾' : '▸';
        if (subCount) subCount.textContent = subList.length + 'Item';
        subWrap.innerHTML = '<table class="swarm-table"><thead><tr><th>Phase</th><th>Owner</th><th class="num">Count</th><th class="num">Total time</th><th class="num">Average time</th><th class="num">Tokens</th><th class="num">Cost</th></tr></thead><tbody>' + subList.map((s) => '<tr><td><span class="swarm-proc-tag">' + esc(lbl(s&&s.stage)) + '</span></td><td><code>' + esc(String(s&&s.actor||'')) + '</code></td><td class="num">' + esc(String(s&&s.count||0)) + '</td><td class="num">' + esc(fmtDur(s&&s.totalDurationMs)) + '</td><td class="num">' + esc(fmtDur(s&&s.avgDurationMs)) + '</td><td class="num">' + esc(fmtTok(s&&s.totalTokens)) + '</td><td class="num">' + esc(fmtCost(s&&s.costJpy)) + '</td></tr>').join('') + '</tbody></table>';
      }
    }

    // Roles & History
    renderRoles(ctx);
    renderHistory(ctx);

    // Logs
    const logSec = $('swarmLogSection'), logWrap = $('swarmLogWrap'), logCount = $('swarmLogCount'), logBtn = $('swarmLogToggleBtn'), logIcon = $('swarmLogToggleIcon'), logSeg = $('swarmLogFilterSeg');
    if (logSec && logWrap) {
      const logRes = buildSwarmLogInnerHtml(ctx);
      if (logRes.hidden) {
        logSec.hidden = true; logWrap.hidden = true; logWrap.innerHTML = '';
      } else {
        logSec.hidden = false; logWrap.hidden = false;
        if (logWrap.classList) { if (swarmLogExpanded) logWrap.classList.remove('is-compact'); else logWrap.classList.add('is-compact'); }
        if (logBtn) logBtn.setAttribute('aria-expanded', swarmLogExpanded ? 'true' : 'false');
        if (logIcon) logIcon.textContent = swarmLogExpanded ? '▾' : '▸';
        const fBtns = qAll(logSeg, 'button[data-swarm-log-filter]');
        for (let i = 0; i < fBtns.length; i += 1) {
          const act = fBtns[i].getAttribute('data-swarm-log-filter') === swarmLogFilter;
          if (act) fBtns[i].classList.add('is-active'); else fBtns[i].classList.remove('is-active');
          fBtns[i].setAttribute('aria-selected', act ? 'true' : 'false');
        }
        if (logCount) logCount.textContent = logRes.countText;
        logWrap.innerHTML = logRes.html;
      }
    }
  }

  // --- Event wiring (delegated, zero inline handlers) ---
  const navToggle = $('tmNavToggle');
  if (navToggle) navToggle.addEventListener('click', () => { navExpanded = !navExpanded; applyActiveNav(); });
  const navRail = $('tmNavRail');
  if (navRail) navRail.addEventListener('click', (e) => {
    const btn = e.target && e.target.closest ? e.target.closest('button[data-nav]') : null;
    if (!btn) return;
    activeNav = btn.getAttribute('data-nav') || 'topo';
    applyActiveNav();
  });
  const tfSeg = $('tmTfSeg');
  if (tfSeg) tfSeg.addEventListener('click', (e) => {
    const btn = e.target && e.target.closest ? e.target.closest('button[data-tf]') : null;
    if (!btn) return;
    tfMode = btn.getAttribute('data-tf') === '1h' ? '1h' : 'live';
    render();
  });

  const refreshBtn = $('orchQueueRefreshBtn');
  if (refreshBtn) refreshBtn.addEventListener('click', () => vscode.postMessage({ type: 'orchestratorAction', action: 'refresh' }));
  const postStatsBtn = $('swarmPostStatsBtn');
  if (postStatsBtn) postStatsBtn.addEventListener('click', () => vscode.postMessage({ type: 'orchestratorAction', action: 'postStats' }));
  const focusChatBtn = $('flowFocusChatBtn');
  if (focusChatBtn) focusChatBtn.addEventListener('click', () => vscode.postMessage({ type: 'focusChat' }));

  const decBanner = $('flowDecisionBanner');
  if (decBanner) decBanner.addEventListener('click', (e) => {
    const t = e.target;
    const actBtn = t && t.closest ? t.closest('button[data-orch-action]') : null;
    if (actBtn) {
      const action = actBtn.getAttribute('data-orch-action'), slug = actBtn.getAttribute('data-orch-slug');
      if (action && slug) vscode.postMessage({ type: 'orchestratorAction', action, target: slug });
      return;
    }
    const jmp = t && t.closest ? t.closest('button[data-bn-jump]') : null;
    if (jmp) {
      const dest = jmp.getAttribute('data-bn-jump');
      if (dest === 'git') { activeNav = 'perf'; perfRes = 'git'; }
      else { activeNav = 'topo'; topoMode = 'now'; selectedTopoNode = ''; }
      render();
    }
  });

  const flowBoard = $('swarmFlowBoard');
  if (flowBoard) {
    flowBoard.addEventListener('click', (e) => {
      const t = e.target;
      const actBtn = t && t.closest ? t.closest('button[data-orch-action]') : null;
      if (actBtn) {
        const action = actBtn.getAttribute('data-orch-action'), slug = actBtn.getAttribute('data-orch-slug');
        if (action && slug) vscode.postMessage({ type: 'orchestratorAction', action, target: slug });
        return;
      }
      const batchBtn = t && t.closest ? t.closest('button[data-batch-action]') : null;
      if (batchBtn) {
        const bAct = batchBtn.getAttribute('data-batch-action'), bId = batchBtn.getAttribute('data-batch-id');
        if (bAct && bId) vscode.postMessage({ type: 'orchestratorAction', action: bAct === 'promote' ? 'promoteBatch' : 'discardBatch', target: bId });
        return;
      }
      const tmBtn = t && t.closest ? t.closest('button[data-tmode]') : null;
      if (tmBtn) { topoMode = tmBtn.getAttribute('data-tmode') || 'now'; render(); return; }
      const clrEdge = t && t.closest ? t.closest('button[data-topo-clear-edge]') : null;
      if (clrEdge) { selectedTopoEdge = ''; render(); return; }
      const eEl = t && t.closest ? t.closest('[data-topo-edge]') : null;
      if (eEl) { selectedTopoEdge = eEl.getAttribute('data-topo-edge') || ''; selectedTopoNode = ''; render(); return; }
      const fCmt = t && t.closest ? t.closest('button[data-finding-comment]') : null;
      if (fCmt) {
        const taskSlug = fCmt.getAttribute('data-comment-task') || '';
        const label = fCmt.getAttribute('data-comment-label') || 'Execution flow feedback';
        const quote = fCmt.getAttribute('data-comment-quote') || '';
        const fallbackMsgId = typeof flowState.latestAssistantMsgId === 'string' ? flowState.latestAssistantMsgId : '';
        openCommentBox({ targetKind: 'swarm-row', ...(fallbackMsgId ? { msgId: fallbackMsgId } : {}), ...(taskSlug ? { taskSlug } : {}), label, ...(quote ? { quote } : {}) });
        return;
      }
      const nEl = t && t.closest ? t.closest('[data-topo-node]') : null;
      if (nEl) { selectedTopoNode = nEl.getAttribute('data-topo-node') || 'O'; selectedTopoEdge = ''; render(); return; }
      const reBtn = t && t.closest ? t.closest('button[data-topo-reinstruct]') : null;
      if (reBtn) {
        const slug = reBtn.getAttribute('data-topo-reinstruct') || '';
        openCommentBox({ targetKind: 'swarm-row', ...(flowState.latestAssistantMsgId ? { msgId: flowState.latestAssistantMsgId } : {}), taskSlug: slug, label: 'Revised instructions: ' + slug, quote: slug + ' — reason for hold and plan to resume' });
        return;
      }
      const gNav = t && t.closest ? t.closest('button[data-goto-nav]') : null;
      if (gNav) { activeNav = gNav.getAttribute('data-goto-nav') || 'details'; if (activeNav === 'details') swarmLogExpanded = true; render(); return; }
      const gPerf = t && t.closest ? t.closest('button[data-goto-perf]') : null;
      if (gPerf) { activeNav = 'perf'; perfRes = gPerf.getAttribute('data-goto-perf') || 'proctime'; render(); }
    });
    flowBoard.addEventListener('change', (e) => {
      const sel = e.target && e.target.id === 'tmTopoScopeSel' ? e.target : null;
      if (sel) { topoScope = sel.value || '__all__'; render(); }
    });
  }

  const procSearchEl = $('tmProcSearch');
  if (procSearchEl) procSearchEl.addEventListener('input', (e) => { procSearch = String(e.target && e.target.value || ''); render(); });

  const groupSeg = $('swarmGroupSeg');
  if (groupSeg) groupSeg.addEventListener('click', (e) => {
    const btn = e.target && e.target.closest ? e.target.closest('button[data-swarm-group]') : null;
    if (!btn) return;
    const mode = btn.getAttribute('data-swarm-group');
    if (mode === 'task' || mode === 'chronological' || mode === 'process') { swarmTableGroupMode = mode; render(); }
  });

  const tableWrap = $('swarmTableWrap');
  if (tableWrap) {
    tableWrap.addEventListener('scroll', syncSwarmTableOverflow);
    tableWrap.addEventListener('click', (e) => {
      const t = e.target;
      const gotoEl = t && t.closest ? t.closest('[data-goto-perf]') : null;
      if (gotoEl) { activeNav = 'perf'; perfRes = gotoEl.getAttribute('data-goto-perf') || 'netio'; render(); return; }
      const btn = t && t.closest ? t.closest('button.swarm-row-comment-btn') : null;
      if (!btn) return;
      const taskSlug = btn.getAttribute('data-comment-task') || '';
      const label = btn.getAttribute('data-comment-label') || 'Execution flow';
      const quote = btn.getAttribute('data-comment-quote') || '';
      const fallbackMsgId = typeof flowState.latestAssistantMsgId === 'string' ? flowState.latestAssistantMsgId : '';
      openCommentBox({ targetKind: 'swarm-row', ...(fallbackMsgId ? { msgId: fallbackMsgId } : {}), ...(taskSlug ? { taskSlug } : {}), label, ...(quote ? { quote } : {}) });
    });
  }

  const panelPerf = $('panelPerf');
  if (panelPerf) panelPerf.addEventListener('click', (e) => {
    const t = e.target;
    const rBtn = t && t.closest ? t.closest('button[data-res]') : null;
    if (rBtn) { perfRes = rBtn.getAttribute('data-res') || 'proctime'; render(); return; }
    const ptBtn = t && t.closest ? t.closest('button[data-ptmode]') : null;
    if (ptBtn) { ptMode = ptBtn.getAttribute('data-ptmode') || 'tiles'; render(); return; }
    const tyBtn = t && t.closest ? t.closest('button[data-ty]') : null;
    if (tyBtn) { tileYAxis = tyBtn.getAttribute('data-ty') || 'shared'; render(); return; }
    const tsBtn = t && t.closest ? t.closest('button[data-toksort]') : null;
    if (tsBtn) { tokSort = tsBtn.getAttribute('data-toksort') || 'tokens'; render(); return; }
    const hEl = t && t.closest ? t.closest('[data-hour]') : null;
    if (hEl) { selectedHourKey = hEl.getAttribute('data-hour') || ''; userPinnedHour = true; render(); return; }
    const tile = t && t.closest ? t.closest('[data-tile-slug]') : null;
    if (tile) { selectedTileId = tile.getAttribute('data-tile-slug') || ''; render(); return; }
    const gNav = t && t.closest ? t.closest('button[data-goto-nav]') : null;
    if (gNav) { activeNav = gNav.getAttribute('data-goto-nav') || 'topo'; render(); }
  });

  const cmtClose = $('flowCommentCloseBtn'); if (cmtClose) cmtClose.addEventListener('click', closeCommentBox);
  const cmtSend = $('flowCommentSendBtn'); if (cmtSend) cmtSend.addEventListener('click', sendCommentFromBox);
  const cmtInp = $('flowCommentInput');
  if (cmtInp) cmtInp.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.preventDefault(); closeCommentBox(); return; }
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); sendCommentFromBox(); }
  });

  const subToggle = $('swarmSubStageToggleBtn');
  if (subToggle) subToggle.addEventListener('click', () => { swarmSubStageExpanded = !swarmSubStageExpanded; render(); });
  const logToggle = $('swarmLogToggleBtn');
  if (logToggle) logToggle.addEventListener('click', () => { swarmLogExpanded = !swarmLogExpanded; render(); });
  const logWrap = $('swarmLogWrap');
  if (logWrap) logWrap.addEventListener('click', () => { if (!swarmLogExpanded) { swarmLogExpanded = true; render(); } });
  const logFilterSeg = $('swarmLogFilterSeg');
  if (logFilterSeg) logFilterSeg.addEventListener('click', (e) => {
    const btn = e.target && e.target.closest ? e.target.closest('button[data-swarm-log-filter]') : null;
    if (!btn) return;
    const mode = btn.getAttribute('data-swarm-log-filter');
    if (mode === 'decision' || mode === 'log' || mode === 'all') { swarmLogFilter = mode; render(); }
  });

  window.addEventListener('resize', syncSwarmTableOverflow);
  window.addEventListener('message', (event) => {
    const msg = event && event.data;
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'flowState') {
      flowState = Object.assign({}, flowState, msg);
      if (!$('oldFlow')?.hidden) render();
    }
  });

  vscode.postMessage({ type: 'ready' });
  ${cockpitScript}
})();
</script>
</body>
</html>`;
}
