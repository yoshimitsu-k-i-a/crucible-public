// Shared by the chat navigator, inline summary and per-chat execution flow.
export const chatDecisionScopeScript = String.raw`
  function decisionChats(request, items) {
    if (!request) return [];
    const source = String(request.sourceChatId || '').trim();
    if (source) return [source];
    const targets = new Set([request.workOrderId, ...(Array.isArray(request.affectedWorkOrders) ? request.affectedWorkOrders : [])]);
    const chats = new Set();
    for (const id of targets) {
      if (typeof id !== 'string' || !id || id === 'workspace' || id === 'repo-main') continue;
      if (id.startsWith('chat-')) chats.add(id.slice(5));
      for (const item of items) {
        if (item && item.slug === id && item.sourceChatId) chats.add(String(item.sourceChatId).trim());
      }
    }
    return [...chats].filter(Boolean);
  }
`;
