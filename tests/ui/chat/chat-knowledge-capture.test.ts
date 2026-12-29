import { describe, expect, it } from 'vitest';
import { parseSlashCommand, type ParsedSlashCommand } from '../../../vscode-extension/src/chat/chat-runner.js';

describe('/knowledge slash command', () => {
  it.each<[string, ParsedSlashCommand]>([
    ['/knowledge', { kind: 'cli', command: 'knowledge', cliArgs: ['knowledge', 'list'] }],
    ['/knowledge list', { kind: 'cli', command: 'knowledge', cliArgs: ['knowledge', 'list'] }],
    ['/knowledge ls --stale-only', { kind: 'cli', command: 'knowledge', cliArgs: ['knowledge', 'list', '--stale-only'] }],
    ['/knowledge search CSP', { kind: 'cli', command: 'knowledge', cliArgs: ['knowledge', 'search', 'CSP'] }],
    ['/knowledge check --strict', { kind: 'cli', command: 'knowledge', cliArgs: ['knowledge', 'check', '--strict'] }],
    ['/knowledge audit --json', { kind: 'cli', command: 'knowledge', cliArgs: ['knowledge', 'check', '--json'] }],
    ['/knowledge refresh my-card', { kind: 'cli', command: 'knowledge', cliArgs: ['knowledge', 'refresh', 'my-card'] }],
    ['/knowledge add my-card --title "Hello"', { kind: 'cli', command: 'knowledge', cliArgs: ['knowledge', 'add', 'my-card', '--title', 'Hello'] }],
  ])('parses %s', (input, expected) => {
    expect(parseSlashCommand(input)).toEqual(expected);
  });

  it.each<string>([
    '/knowledge refresh',
    '/knowledge refresh --json',
    '/knowledge add',
    '/knowledge add --title x',
    '/knowledge unknown-sub',
  ])('rejects invalid command %s', (input) => {
    const parsed = parseSlashCommand(input);
    expect(parsed?.kind).toBe('error');
  });
});
