/**
 * Render repeated exact file grants once per directory in the worker prompt.
 * Keep the on-disk contract untouched. Do not reinterpret prose, exclusions,
 * glob syntax or code examples as lists of files.
 */
export function compactWorkerScope(spec: string): { markdown: string; listedRules?: string[] } {
  const unchanged = { markdown: spec };
  const eol = spec.includes('\r\n') ? '\r\n' : '\n';
  const lines = spec.split(eol);
  const start = lines.indexOf('## Target Scope');
  if (start < 0 || lines.lastIndexOf('## Target Scope') !== start ||
      lines.slice(0, start).some(line => /^\s*(?:```|~~~)/.test(line))) return unchanged;
  const groups = new Map<string, string[]>();
  const listedRules: string[] = [];
  let end = start + 1;
  for (; end < lines.length && !/^#{1,2} /.test(lines[end]!); ++end) {
    const line = lines[end]!;
    if (!line.trim()) continue;
    const rule = /^- `([\w./?*-]+)`$/.exec(line)?.[1];
    if (!rule) return unchanged;
    listedRules.push(rule);
    const split = rule.lastIndexOf('/') + 1;
    const prefix = /[?*]/.test(rule) || split === rule.length ? '' : rule.slice(0, split);
    const names = groups.get(prefix) ?? [];
    names.push(rule.slice(prefix.length));
    groups.set(prefix, names);
  }
  const compact = ['', ...[...groups].flatMap(([prefix, names]) =>
    prefix && names.length > 1
      ? ['- Only these files under `' + prefix + '` — ' + names.map(n => '`' + n + '`').join(', ')]
      : names.map(n => '- `' + prefix + n + '`')), ''];
  const markdown = [...lines.slice(0, start + 1), ...compact, ...lines.slice(end)].join(eol);
  return markdown.length < spec.length ? { markdown, listedRules } : unchanged;
}
