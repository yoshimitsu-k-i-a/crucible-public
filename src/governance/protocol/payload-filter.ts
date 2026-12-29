const PHYSICAL_PATH_LEAK_RE =
  /(?:^|[\s`(])(?:src|vscode-extension|tests|scripts|\.crucible-runtime)\/|\.(?:ts|tsx|js|mjs|cjs|json)\b|[A-Za-z]:\\|```|\bat\s+\S+\s+\([^)]+:\d+:\d+\)/i;

/** Returns true if text contains repo file paths, source extensions, Windows paths, stack traces, or fenced code. */
export function containsPhysicalPathLeak(text: string): boolean {
  return PHYSICAL_PATH_LEAK_RE.test(text);
}

/** Rejects strings containing implementation-level paths, extensions, stack traces, or fenced code blocks. */
export function assertOrchestratorPayloadClean(value: string, fieldName: string): void {
  if (containsPhysicalPathLeak(value)) {
    throw new Error(`Orchestrator payload field "${fieldName}" contains forbidden implementation details (file path, extension, stack trace, or code fence).`);
  }
}

/** Redacts physical paths, source extensions, code fences, and stack trace lines for O-facing summaries. */
export function sanitizeTextForOrchestrator(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, '[code-omitted]')
    .replace(/^\s*at\s+\S+\s+\([^)]+:\d+:\d+\)\s*$/gm, '[stack-omitted]')
    .replace(/[A-Za-z]:\\[^\s)'"`]+/g, '[path-omitted]')
    .replace(/(?:^|(?<=[\s`(]))(?:src|vscode-extension|tests|scripts|\.crucible-runtime)\/[^\s)'"`,;]+/gi, '[path-omitted]')
    .replace(/\b[\w.-]+\.(?:ts|tsx|js|mjs|cjs|json)\b/gi, '[file-omitted]')
    .trim();
}
