/** Check the content of a goal or criterion without imposing language or length rules. */
export function hasOrderContent(text: string): boolean {
  return text.replace(/<!--[\s\S]*?(?:-->|$)/g, '').split(/\r?\n/).some(line => {
    const body = line.trim().replace(/^(?:[-+*]|\d+[.)])\s+/, '')
      .replace(/^\[[ xX]\]\s*/, '').replace(/^[*_\x60]+|[\s*_\x60.!?。！？:：]+$/g, '');
    return /[\p{L}\p{N}]/u.test(body) && !/^(?:todo|tbd|n\/?a|placeholder|未定|未記入|要記入|<fill-in>|<describe>)$/i.test(body);
  });
}

/** Only runtime orders require this minimum even if general spec lint is advisory. */
export const REQUIRED_WORK_ORDER_ERRORS = new Set([
  'MISSING_SECTION', 'EMPTY_TARGET_SCOPE', 'EMPTY_GOAL', 'EMPTY_ACCEPTANCE_CRITERIA',
]);
