/** Test execution alone does not require permission to edit tests. */
export function requiresUnitTestChanges(criteria: readonly string[]): boolean {
  return criteria.some(line => {
    const text = line.trim().replace(/^[-*]\s+/, '');
    return /単体テスト(?:を|の)?(?:追加|作成|変更|更新)(?!しない|せず|不要|禁止|しなく|しません|しないで)/.test(text) ||
      /(?:^|[.。]\s*)(?:add|write|update|modify)\s+(?:\w+\s+){0,3}unit tests?\b/i.test(text);
  });
}
