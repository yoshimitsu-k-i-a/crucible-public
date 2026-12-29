const ambiguous = '対象が存在しないか、設定が重複しています。';

// JSON.parse already checked the syntax. Walk only the containers along the selected
// route, skipping quoted strings as units so command text can contain braces and quotes.
export function replaceArray(source: string, route: (string | number)[], field: string, paths: string[]) {
  const tokens = [...source.matchAll(/"(?:\\[\s\S]|[^"\\])*"|[{}\[\],:]|[^\s{}\[\],:"]+/g)];
  function children(index: number) {
    const object = tokens[index]![0] === '{';
    const seen = new Set<string | number>();
    const spans = [];
    let i = index + 1;
    while (tokens[i]![0] !== (object ? '}' : ']')) {
      const key = tokens[i]!;
      const id: string | number = object ? JSON.parse(key[0]) : spans.length;
      if (seen.has(id)) throw Error(ambiguous);
      seen.add(id);
      if (object) i += 2;
      const value = i;
      let depth = 0;
      do {
        const token = tokens[i++]![0];
        if (token === '{' || token === '[') depth++;
        if (token === '}' || token === ']') depth--;
      } while (depth);
      const last = tokens[i - 1]!;
      spans.push({ id, start: key.index, keyEnd: key.index + key[0].length, value, end: last.index + last[0].length });
      if (tokens[i]![0] === ',') i++;
    }
    return spans;
  }
  let owner = 0;
  for (const part of route) {
    const next = children(owner).find(item => item.id === part);
    if (!next) throw Error(ambiguous);
    owner = next.value;
  }
  const siblings = children(owner);
  const i = siblings.findIndex(item => item.id === field);
  const property = siblings[i];
  if (!property) {
    if (!paths.length) return source;
    // A valid command always has name and command. Match the existing separator and spacing.
    const last = siblings.at(-1)!;
    const separator = source.slice(siblings.at(-2)!.end, last.start);
    const colon = source.slice(last.keyEnd, tokens[last.value]!.index);
    return source.slice(0, last.end) + separator + JSON.stringify(field) + colon + JSON.stringify(paths) + source.slice(last.end);
  }
  if (!paths.length) {
    return i ? source.slice(0, siblings[i - 1]!.end) + source.slice(property.end)
      : source.slice(0, property.start) + source.slice(siblings[1]!.start);
  }
  const start = tokens[property.value]!.index + 1, end = property.end - 1;
  const items = children(property.value);
  const [head, second] = items;
  const prefix = head ? source.slice(start, head.start) : '';
  const suffix = head ? source.slice(items.at(-1)!.end, end) : '';
  const separator = head && second ? source.slice(head.end, second.start) : ',' + prefix;
  return source.slice(0, start) + prefix + paths.map(p => JSON.stringify(p)).join(separator) + suffix + source.slice(end);
}
