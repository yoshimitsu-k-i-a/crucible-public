import type { ActivityItem, ActivityState } from './chat-store.js';
import { findTranscriptPath, type SubagentTranscriptInfo, type TranscriptMonitorSnapshot } from './transcript-monitor.js';

export interface ActivityTreeNode {
  item: ActivityItem;
  children: ActivityTreeNode[];
  depth: number;
  descendantCount: number;
  runningDescendants: number;
  errorDescendants: number;
}

/** Builds a rooted activity forest using only explicit parentId relationships; never infers parenthood. */
export function buildActivityForest(items: readonly ActivityItem[]): ActivityTreeNode[] {
  const list = Array.isArray(items) ? items : [];
  const nodes: ActivityTreeNode[] = list.map((item) => ({
    item,
    children: [],
    depth: 0,
    descendantCount: 0,
    runningDescendants: 0,
    errorDescendants: 0,
  }));

  const byId = new Map<string, ActivityTreeNode>();
  for (const node of nodes) {
    if (node.item && node.item.id && !byId.has(node.item.id)) byId.set(node.item.id, node);
  }

  const assignedParent = new Map<ActivityTreeNode, ActivityTreeNode>();
  const roots: ActivityTreeNode[] = [];

  const createsCycle = (node: ActivityTreeNode, parent: ActivityTreeNode): boolean => {
    let cur: ActivityTreeNode | undefined = parent;
    while (cur) {
      if (cur === node) return true;
      cur = assignedParent.get(cur);
    }
    return false;
  };

  for (const node of nodes) {
    const rawPid = node.item && typeof node.item.parentId === 'string' ? node.item.parentId.trim() : '';
    const parent = rawPid ? byId.get(rawPid) : undefined;
    if (parent && parent !== node && !createsCycle(node, parent)) {
      assignedParent.set(node, parent);
      parent.children.push(node);
    } else {
      roots.push(node);
    }
  }

  const computeStats = (node: ActivityTreeNode, depth: number): void => {
    node.depth = depth;
    let desc = 0;
    let runDesc = 0;
    let errDesc = 0;
    for (const child of node.children) {
      computeStats(child, depth + 1);
      desc += 1 + child.descendantCount;
      const st = child.item && child.item.state;
      runDesc += (st === 'running' ? 1 : 0) + child.runningDescendants;
      errDesc += (st === 'error' ? 1 : 0) + child.errorDescendants;
    }
    node.descendantCount = desc;
    node.runningDescendants = runDesc;
    node.errorDescendants = errDesc;
  };

  for (const root of roots) computeStats(root, 0);
  return roots;
}

function adoptActivityId(
  activities: ActivityItem[],
  logLinks: Record<string, string>,
  target: ActivityItem,
  newId: string,
): void {
  const oldId = target.id;
  target.id = newId;
  if (oldId === newId) return;
  for (const item of activities) {
    if (item.parentId === oldId) item.parentId = newId;
  }
  if (logLinks[oldId] && !logLinks[newId]) {
    logLinks[newId] = logLinks[oldId]!;
    delete logLinks[oldId];
  }
}

function upsertActivity(activities: ActivityItem[], next: ActivityItem): void {
  const existing = activities.find((a) => a.id === next.id);
  if (existing) {
    existing.state = next.state;
    if (next.detail) existing.detail = next.detail;
    if (next.parentId) existing.parentId = next.parentId;
    if (next.durationSec !== undefined) existing.durationSec = next.durationSec;
    if (next.logLink) existing.logLink = next.logLink;
  } else {
    activities.push(next);
  }
}

function upsertSubagentChildren(
  activities: ActivityItem[],
  logLinks: Record<string, string>,
  sub: SubagentTranscriptInfo,
  parentKey: string,
  brainDirs: readonly string[],
): void {
  for (const op of sub.operations ?? []) {
    upsertActivity(activities, {
      id: `op:${sub.conversationId}:${op.id}`,
      parentId: parentKey,
      kind: 'tool',
      label: op.toolName,
      ...(op.detail ? { detail: op.detail } : {}),
      state: op.state,
    });
  }
  for (const task of sub.backgroundTasks ?? []) {
    const bgKey = `bg:${sub.conversationId}:${task.taskId}`;
    upsertActivity(activities, {
      id: bgKey,
      parentId: parentKey,
      kind: 'tool',
      label: task.toolName,
      ...(task.detail ? { detail: task.detail } : {}),
      state: task.active ? 'running' : (task.outcome ?? 'done'),
    });
    if (task.logUri) logLinks[bgKey] = task.logUri;
  }
  for (const nested of sub.subagents ?? []) {
    const nestedKey = `subagent:${nested.conversationId}`;
    const nestedDetail = nested.role ?? nested.typeName;
    upsertActivity(activities, {
      id: nestedKey,
      parentId: parentKey,
      kind: 'tool',
      label: 'invoke_subagent',
      ...(nestedDetail ? { detail: nestedDetail } : {}),
      state: nested.active ? 'running' : (nested.outcome ?? 'done'),
    });
    const nestedLog = nested.logAbsoluteUri ?? findTranscriptPath(nested.conversationId, brainDirs);
    if (nestedLog) logLinks[nestedKey] = nestedLog;
    upsertSubagentChildren(activities, logLinks, nested, nestedKey, brainDirs);
  }
}

/** Merges observed subagent and background task subtrees from a transcript snapshot into live run activities. */
export function mergeTranscriptSnapshotActivities(
  activities: ActivityItem[],
  logLinks: Record<string, string>,
  snap: TranscriptMonitorSnapshot,
  brainDirs: readonly string[],
): void {
  for (const sub of snap.subagents) {
    const key = `subagent:${sub.conversationId}`;
    let existing = activities.find((a) => a.id === key);
    if (!existing) {
      const detailMatch = sub.role || sub.typeName;
      existing = (detailMatch
        ? activities.find((a) => a.label === 'invoke_subagent' && !a.id.startsWith('subagent:') && a.detail === detailMatch)
        : undefined) ?? activities.find((a) => a.label === 'invoke_subagent' && !a.id.startsWith('subagent:'));
      if (existing) adoptActivityId(activities, logLinks, existing, key);
    }
    const nextDetail = sub.role ?? sub.typeName ?? existing?.detail;
    upsertActivity(activities, {
      id: key,
      kind: 'tool',
      label: 'invoke_subagent',
      ...(nextDetail ? { detail: nextDetail } : {}),
      state: sub.active ? 'running' : (sub.outcome ?? 'done'),
    });
    const subLog = sub.logAbsoluteUri ?? findTranscriptPath(sub.conversationId, brainDirs);
    if (subLog) logLinks[key] = subLog;
    upsertSubagentChildren(activities, logLinks, sub, key, brainDirs);
  }

  for (const task of snap.backgroundTasks) {
    const key = `bg:${task.taskId}`;
    let existing = activities.find((a) => a.id === key);
    if (!existing) {
      for (let i = activities.length - 1; i >= 0; i -= 1) {
        const cand = activities[i]!;
        if (cand.id.startsWith('bg:') || cand.id.startsWith('subagent:') || cand.label !== task.toolName) continue;
        const stepMatch = cand.id === `${task.stepIndex}:${task.toolName}` || cand.id === `${task.stepIndex - 1}:${task.toolName}`;
        const detailMatch = Boolean(cand.detail && task.detail && (cand.detail === task.detail || task.detail.includes(cand.detail) || cand.detail.includes(task.detail)));
        if (stepMatch || detailMatch) {
          adoptActivityId(activities, logLinks, cand, key);
          existing = cand;
          break;
        }
      }
    }
    const nextDetail = task.detail || existing?.detail;
    upsertActivity(activities, {
      id: key,
      kind: 'tool',
      label: task.toolName,
      ...(nextDetail ? { detail: nextDetail } : {}),
      state: task.active ? 'running' : (task.outcome ?? 'done'),
    });
    if (task.logUri) logLinks[key] = task.logUri;
  }
}

/** Finalizes run activities when a turn ends, preserving observed states and log links without claiming unverified completion. */
export function finalizeRunActivities(
  activities: readonly ActivityItem[],
  logLinks: Readonly<Record<string, string>>,
  options?: { cancelled?: boolean | undefined; hasError?: boolean | undefined },
): ActivityItem[] {
  const cancelled = Boolean(options?.cancelled);
  return activities.map((a) => {
    const nextState: ActivityState = a.state === 'running'
      ? (cancelled ? 'interrupted' : 'unknown')
      : a.state;
    const link = logLinks[a.id] ?? a.logLink;
    return {
      ...a,
      state: nextState,
      ...(a.parentId ? { parentId: a.parentId } : {}),
      ...(link ? { logLink: link } : {}),
    };
  });
}

export const ACTIVITY_TREE_CSS = [
  'details.steps .step-list{margin-top:5px;max-height:220px}',
  '.step-list.act-tree-root{--tree-indent:18px;--tree-trunk-x:10px;--tree-elbow-y:12px;--tree-line:var(--vscode-tree-indentGuidesStroke,var(--vscode-panel-border,rgba(128,128,128,.45)));list-style:none;margin:0;padding:0;max-height:190px;overflow-y:auto;overflow-x:hidden;font-size:11px;line-height:1.35;min-width:0;max-width:100%}',
  '.act-root-item{list-style:none;margin:0;padding:0;min-width:0;max-width:100%}',
  '.act-root-head{display:flex;align-items:center;gap:6px;padding:2px 4px 2px 6px;min-width:0;max-width:100%;font-size:10.5px;font-weight:600;color:var(--vscode-descriptionForeground,var(--vscode-foreground))}',
  '.act-root-dot{width:7px;height:7px;border-radius:50%;flex-shrink:0;background:var(--vscode-textLink-foreground,#3794ff);opacity:.88}',
  '.act-root-label{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
  '.act-root-count{font-size:10px;opacity:.75;font-weight:500;font-variant-numeric:tabular-nums;flex-shrink:0}',
  '.act-tree-list,.act-children{list-style:none;margin:0;padding:0 0 0 var(--tree-indent);position:relative;min-width:0;max-width:100%}',
  '.act-node{position:relative;list-style:none;margin:0;padding:2px 0 0 0;min-width:0;max-width:100%}',
  '.act-node::before{content:"";position:absolute;left:calc(var(--tree-trunk-x) - var(--tree-indent));top:0;width:calc(var(--tree-indent) - var(--tree-trunk-x) - 2px);height:var(--tree-elbow-y);border-left:1px solid var(--tree-line);border-bottom:1px solid var(--tree-line);border-bottom-left-radius:5px;pointer-events:none}',
  '.act-node:not(:last-child)::after{content:"";position:absolute;left:calc(var(--tree-trunk-x) - var(--tree-indent));top:calc(var(--tree-elbow-y) - 5px);bottom:0;border-left:1px solid var(--tree-line);pointer-events:none}',
  '.act-row{display:flex;align-items:flex-start;gap:5px;padding:3px 5px 3px 3px;border-radius:5px;min-width:0;max-width:100%;transition:background-color .12s ease}',
  '.act-row:hover{background:var(--vscode-list-hoverBackground,rgba(127,127,127,.12))}',
  '.act-toggle{appearance:none;flex-shrink:0;width:14px;height:14px;margin-top:1px;padding:0;border:1px solid transparent;border-radius:3px;background:transparent;color:var(--vscode-foreground);cursor:pointer;display:inline-flex;align-items:center;justify-content:center;font-size:10px;line-height:1;opacity:.85}',
  '.act-toggle:hover{opacity:1;background:var(--vscode-toolbar-hoverBackground,rgba(127,127,127,.2));border-color:var(--vscode-panel-border)}',
  '.act-marker{width:7px;height:7px;margin-top:4px;flex-shrink:0;display:inline-block;box-sizing:border-box;border-radius:50%}',
  '.act-marker.is-running{background:var(--vscode-textLink-foreground,#3794ff)}',
  '.act-marker.is-done{background:var(--vscode-descriptionForeground,#8c8c8c);opacity:.85}',
  '.act-marker.is-error{background:var(--vscode-errorForeground,#f48771);border-radius:2px;transform:rotate(45deg)}',
  '.act-marker.is-interrupted{background:transparent;border:1.5px solid var(--vscode-editorWarning-foreground,#cca700)}',
  '.act-marker.is-unknown{background:transparent;border:1.5px dashed var(--vscode-editorWarning-foreground,#cca700)}',
  '@keyframes crucible-act-pulse{0%,100%{opacity:1;transform:scale(1)}50%{opacity:.45;transform:scale(.82)}}',
  '@media (prefers-reduced-motion:no-preference){.act-marker.is-running{animation:crucible-act-pulse 1.6s ease-in-out infinite}}',
  '@media (prefers-reduced-motion:reduce){.act-marker.is-running{animation:none !important}}',
  '.act-content{flex:1 1 0;min-width:0;max-width:100%;display:flex;flex-wrap:wrap;align-items:baseline;justify-content:space-between;gap:2px 6px}',
  '.act-main{flex:1 1 120px;min-width:0;max-width:100%;overflow-wrap:anywhere;word-break:break-word}',
  '.act-label{font-weight:600}',
  '.act-detail{opacity:.86;overflow-wrap:anywhere;word-break:break-word}',
  '.act-aside{display:inline-flex;align-items:center;gap:5px;flex-wrap:wrap;max-width:100%;flex-shrink:0}',
  '.act-branch-summary{font-size:10px;line-height:1.3;padding:0 5px;border-radius:999px;background:var(--vscode-badge-background,rgba(127,127,127,.18));color:var(--vscode-badge-foreground,var(--vscode-foreground));white-space:nowrap;max-width:100%;overflow:hidden;text-overflow:ellipsis}',
  '.act-meta{font-size:10px;opacity:.78;white-space:nowrap;font-variant-numeric:tabular-nums}',
  '.act-meta.is-error{color:var(--vscode-errorForeground,#f48771);opacity:1;font-weight:600}',
  '.act-meta.is-interrupted,.act-meta.is-unknown{color:var(--vscode-editorWarning-foreground,#cca700);opacity:1}',
  '.step-link{font-size:10px;color:var(--vscode-textLink-foreground);text-decoration:underline;white-space:nowrap;flex-shrink:0;cursor:pointer}',
  '@media (max-width:340px){.step-list.act-tree-root{--tree-indent:16px;--tree-trunk-x:9px;--tree-elbow-y:11px;font-size:10.5px}.act-row{gap:4px;padding:2px 3px 2px 2px}.act-main{flex-basis:96px}}',
].join('\n');

export const ACTIVITY_TREE_SCRIPT = `
  const ACT_STATE_LABELS = { running: 'Running', done: 'Finished', error: 'Error', interrupted: 'Interrupted', unknown: 'Status unknown' };
  const sessionTreeUi = new Map();
  let treeDomUid = 0;

  function getSessionTreeUi(sessionId){
    const key = sessionId || '__default__';
    let entry = sessionTreeUi.get(key);
    if (!entry) {
      entry = { monExpanded: false, collapsedBranches: new Set(), expandedDetails: new Set() };
      sessionTreeUi.set(key, entry);
    }
    return entry;
  }

  function clearLiveCollapsedBranches(ui){
    if (!ui || !ui.collapsedBranches) return;
    for (const k of Array.from(ui.collapsedBranches)) {
      if (String(k).indexOf('live:') === 0) ui.collapsedBranches.delete(k);
    }
  }

  function pruneSessionTreeUi(sessions, activeId, runningIds){
    if (Array.isArray(sessions) && sessions.length > 0) {
      const valid = new Set(sessions.map((s) => s && s.id).filter(Boolean));
      if (activeId) valid.add(activeId);
      for (const key of Array.from(sessionTreeUi.keys())) {
        if (key !== '__default__' && !valid.has(key)) sessionTreeUi.delete(key);
      }
    }
    if (Array.isArray(runningIds)) {
      const runningSet = new Set(runningIds);
      for (const [key, ui] of sessionTreeUi.entries()) {
        if (key !== '__default__' && key !== activeId && !runningSet.has(key)) {
          ui.monExpanded = false;
          clearLiveCollapsedBranches(ui);
        }
      }
    }
  }

  function focusTreeEl(el){
    if (!el || !el.focus) return;
    try { el.focus({ preventScroll: true }); } catch { el.focus(); }
  }

  ${buildActivityForest.toString().replace(/^\s*export\s+/, '')}

  function normActivityState(raw){
    return raw === 'running' || raw === 'done' || raw === 'error' || raw === 'interrupted' || raw === 'unknown' ? raw : 'done';
  }

  function formatBranchSummary(node){
    const parts = [];
    if (node.runningDescendants > 0) parts.push('Running ' + node.runningDescendants);
    if (node.errorDescendants > 0) parts.push('Error ' + node.errorDescendants);
    return 'Children ' + node.descendantCount + (parts.length ? ' (' + parts.join(' · ') + ')' : '');
  }

  function renderTreeNodeHtml(node, logLinks, scopeKey, ui){
    const a = node.item || {};
    const nodeId = String(a.id || '');
    const st = normActivityState(a.state);
    const stLabel = ACT_STATE_LABELS[st] || 'Finished';
    const meta = stLabel + (a.durationSec !== undefined ? ' · ' + Number(a.durationSec).toFixed(1) + 's' : '');
    const resolvedLink = (logLinks && nodeId && logLinks[nodeId]) || a.logLink || '';
    const focusBase = scopeKey + ':' + nodeId;
    const linkHtml = resolvedLink
      ? '<a href="#" class="step-link file-link" data-file="'+esc(resolvedLink)+'" data-tree-focus-key="'+esc('link:' + focusBase)+'">Log</a>'
      : '';
    const hasKids = node.children.length > 0;
    const collapsed = hasKids && ui.collapsedBranches.has(focusBase);
    const rowTitle = String(a.label || '') + (a.detail ? ' (' + String(a.detail) + ')' : '');
    let toggleHtml = '', summaryHtml = '', childrenHtml = '';
    if (hasKids) {
      treeDomUid += 1;
      const listId = 'act-ch-' + treeDomUid;
      const ariaLabel = rowTitle + (collapsed ? ' · Expand children' : ' · Collapse children');
      toggleHtml = '<button type="button" class="act-toggle" data-tree-scope="'+esc(scopeKey)+'" data-node-id="'+esc(nodeId)+'" data-branch-title="'+esc(rowTitle)+'" data-tree-focus-key="'+esc('toggle:' + focusBase)+'" aria-expanded="'+(collapsed?'false':'true')+'" aria-controls="'+esc(listId)+'" aria-label="'+esc(ariaLabel)+'">'+(collapsed?'▸':'▾')+'</button>';
      summaryHtml = '<span class="act-branch-summary"'+(collapsed?'':' hidden')+'>'+esc(formatBranchSummary(node))+'</span>';
      childrenHtml = '<ul class="act-children" id="'+esc(listId)+'"'+(collapsed?' hidden':'')+'>'+node.children.map((ch) => renderTreeNodeHtml(ch, logLinks, scopeKey, ui)).join('')+'</ul>';
    }
    return '<li class="act-node '+(hasKids?'is-branch':'is-leaf')+'" data-node-id="'+esc(nodeId)+'">' +
      '<div class="act-row">' + toggleHtml + '<span class="act-marker is-'+st+'" aria-hidden="true"></span>' +
        '<div class="act-content">' +
          '<span class="act-main"><strong class="act-label">'+esc(a.label || '')+'</strong>'+(a.detail?'<span class="act-detail"> ('+esc(a.detail)+')</span>':'')+'</span>' +
          '<span class="act-aside">'+summaryHtml+'<span class="act-meta is-'+st+'">'+esc(meta)+'</span>'+linkHtml+'</span>' +
        '</div>' +
      '</div>' + childrenHtml + '</li>';
  }

  function renderActivityTreeHtml(acts, logLinks, scopeKey, sessionId){
    const list = Array.isArray(acts) ? acts : [];
    if (!list.length) return '';
    const ui = getSessionTreeUi(sessionId);
    const body = buildActivityForest(list).map((node) => renderTreeNodeHtml(node, logLinks, scopeKey, ui)).join('');
    return '<li class="act-root-item"><div class="act-root-head"><span class="act-root-dot" aria-hidden="true"></span><span class="act-root-label">Background activity</span><span class="act-root-count">'+esc(String(list.length))+'</span></div><ul class="act-tree-list">'+body+'</ul></li>';
  }

  function findClosestLiNode(el){
    if (el && el.closest) {
      const hit = el.closest('li.act-node');
      if (hit) return hit;
    }
    let cur = el && el.parentNode;
    for (let i = 0; i < 6 && cur; i += 1) {
      if (cur.classList && cur.classList.contains('act-node')) return cur;
      cur = cur.parentNode;
    }
    return null;
  }

  function findChildSummaryAndList(btn){
    const li = findClosestLiNode(btn);
    let summaryEl = null;
    let listEl = null;
    const controlsId = btn && btn.getAttribute ? btn.getAttribute('aria-controls') : '';
    if (controlsId && typeof document !== 'undefined' && document.getElementById) {
      listEl = document.getElementById(controlsId);
    }
    if (li && li.querySelector) {
      summaryEl = li.querySelector('.act-branch-summary');
      if (!listEl) listEl = li.querySelector('ul.act-children');
    } else if (li && Array.isArray(li.children)) {
      for (const ch of li.children) {
        if (!listEl && ch.tagName === 'UL') listEl = ch;
      }
    }
    return { summaryEl, listEl };
  }

  function setTreeBranchCollapsed(btn, nextCollapsed, inMonitor){
    if (!btn || !btn.getAttribute) return;
    const scopeKey = btn.getAttribute('data-tree-scope') || '';
    const nodeId = btn.getAttribute('data-node-id') || '';
    if (!scopeKey || !nodeId) return;
    const ui = getSessionTreeUi(state.activeId);
    const branchKey = scopeKey + ':' + nodeId;
    const wasPinned = inMonitor ? syncTimelinePinBeforeMutation() : false;
    const tl = $('timeline');
    const prevTlTop = tl ? tl.scrollTop : 0;
    if (nextCollapsed) ui.collapsedBranches.add(branchKey);
    else ui.collapsedBranches.delete(branchKey);
    const title = btn.getAttribute('data-branch-title') || nodeId;
    if (btn.setAttribute) {
      btn.setAttribute('aria-expanded', nextCollapsed ? 'false' : 'true');
      btn.setAttribute('aria-label', title + (nextCollapsed ? ' · Expand children' : ' · Collapse children'));
    }
    btn.textContent = nextCollapsed ? '▸' : '▾';
    const found = findChildSummaryAndList(btn);
    if (found.listEl) found.listEl.hidden = Boolean(nextCollapsed);
    if (found.summaryEl) found.summaryEl.hidden = !nextCollapsed;
    if (inMonitor) {
      if (wasPinned) {
        pinTimelineToBottom();
        schedulePostLayoutPin();
      } else if (tl) {
        tl.scrollTop = prevTlTop;
        lastKnownScrollTop = tl.scrollTop;
        timelinePinned = false;
      }
    }
  }

  function toggleTreeBranch(btn, inMonitor){
    if (!btn || !btn.getAttribute) return;
    setTreeBranchCollapsed(btn, btn.getAttribute('aria-expanded') !== 'false', inMonitor);
  }

  function handleTreeKeydown(e, inMonitor){
    if (!e || e.isComposing || e.keyCode === 229) return;
    const t = e.target;
    const btn = t && t.closest ? t.closest('button.act-toggle') : (t && t.getAttribute && t.getAttribute('data-tree-scope') ? t : null);
    if (!btn || !btn.getAttribute) return;
    const isExpanded = btn.getAttribute('aria-expanded') !== 'false';
    if (e.key === 'ArrowLeft' && isExpanded) {
      e.preventDefault && e.preventDefault();
      setTreeBranchCollapsed(btn, true, inMonitor);
    } else if (e.key === 'ArrowRight' && !isExpanded) {
      e.preventDefault && e.preventDefault();
      setTreeBranchCollapsed(btn, false, inMonitor);
    }
  }

  function captureTreeFocus(container){
    if (!container || typeof document === 'undefined') return null;
    const active = document.activeElement;
    if (!active || !active.getAttribute) return null;
    const key = active.getAttribute('data-tree-focus-key');
    if (!key) return null;
    if (typeof container.contains === 'function' && !container.contains(active)) return null;
    return key;
  }

  function restoreTreeFocus(container, focusKey){
    if (!container || !focusKey || !container.querySelectorAll) return;
    const candidates = Array.from(container.querySelectorAll('button.act-toggle')).concat(Array.from(container.querySelectorAll('a.step-link')));
    for (const el of candidates) {
      if (el && el.getAttribute && el.getAttribute('data-tree-focus-key') === focusKey) {
        focusTreeEl(el);
        return;
      }
    }
  }
`;
