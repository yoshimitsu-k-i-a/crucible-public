// Shared by the chat sidebar, the inline summary and the execution flow.
export const queueWaitScript = String.raw`
  function isOrchExecuting(item, queue, holder){
    if (holder || getOrchStageMeta(item.stage).group === 'active') return true;
    const sessions = queue?.activeSessions;
    if (!Array.isArray(sessions)) return Boolean(item.activeSessionId);
    return sessions.some(s => s && (!s.status || s.status === 'RUNNING') &&
      (s.itemId ? s.itemId === item.id : (s.id && s.id === item.activeSessionId) || (s.slug && s.slug === item.slug)));
  }

  function queueWait(item, queue){
    const rows = Array.isArray(queue?.deferred) ? queue.deferred : [];
    const row = rows.find(d => d && (d.itemId ? d.itemId === item.id : d.slug && d.slug === item.slug));
    const details = Array.isArray(row?.details) ? row.details : [];
    const reason = row?.reason || (item.stage === 'DEPENDENCY_WAIT' ? 'dependency_unmet' :
      queue?.launchableItemIds?.includes(item.id) ? 'launchable' : '');
    let label = 'Queued', badge = '', targets = [];
    // Dependency details are slug:STAGE. Scope details are slug(overlap:...,hotspot:...).
    // Only display logical identifiers. The latter payload can contain physical paths.
    if (reason.startsWith('dependency_')) {
      targets = details.map(d => /^([a-zA-Z0-9_-]+)(?::[A-Z_]+)?$/.exec(d)?.[1]).filter(Boolean);
      if (reason === 'dependency_blocked') label = 'Prerequisite stopped';
      else if (reason === 'dependency_cycle') label = 'Circular dependency';
      else if (reason === 'dependency_missing' || details.some(d => /:MISSING$/.test(d))) label = 'Unknown prerequisite';
      else { label = 'Waiting for prerequisite'; badge = 'Prerequisite pending'; }
    } else if (reason === 'scope_conflict') {
      targets = details.map(d => /^([a-zA-Z0-9_-]+)(?:\(|$)/.exec(d)?.[1]).filter(Boolean);
      const unspecified = details.some(d => /\(empty_scope_conservative_conflict\)/.test(d));
      label = unspecified ? 'Write scope missing' : 'Write scope conflict';
      badge = unspecified ? 'Missing scope' : 'Scope conflict';
    } else if (reason === 'triage_in_progress') {
      targets = details.filter(d => /^[a-z0-9-]+$/.test(d));
      label = 'Awaiting ruling';
    } else if (reason === 'lane_capacity_reached') label = 'Waiting for execution slot';
    else if (reason === 'merge_lane_busy' || reason === 'serial_merge_pending') label = 'Waiting for integration slot';
    else if (reason === 'merge_disabled') label = 'Integration disabled';
    else if (reason === 'duplicate_design_slug') label = 'Waiting for design of same name';
    else if (reason === 'launchable') {
      label = queue.enabled === false ? 'Ready' : 'Waiting to start';
      if (queue.enabled === false) badge = 'Automatic runs disabled';
    }
    const detail = label + (targets.length ? ' (' + [...new Set(targets)].join(', ') + ')' : '');
    return { label, badge: badge || label, detail };
  }

  function queueWaitSummary(waits){
    const counts = new Map();
    for (const wait of waits) counts.set(wait.label, (counts.get(wait.label) || 0) + 1);
    return [...counts].map(([label, count]) => label + ' ' + count).join(' · ');
  }
`;
