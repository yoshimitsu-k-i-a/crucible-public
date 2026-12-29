import { afterEach, expect, it, vi } from 'vitest';
import { research, researchRequest } from '../../../vscode-extension/src/chat/web-research.js';
import { createVscodeMock } from '../../helpers/vscode-test-harness.js';

function trusted() {
  const { vscode } = createVscodeMock({ workspaceRoot: 'C:/project' });
  Object.assign(vscode.workspace, { isTrusted: true });
  return vscode;
}

it('requires workspace trust before network access', async () => {
  const { vscode } = createVscodeMock({ workspaceRoot: 'C:/project' });
  const fetcher = vi.fn();
  vi.stubGlobal('fetch', fetcher);
  await expect(research(researchRequest('/github textures')!, vscode, undefined)).rejects.toThrow(/trusted workspace/);
  expect(fetcher).not.toHaveBeenCalled();
});

afterEach(() => { vi.unstubAllGlobals(); });

it('uses only the repository identifier and follows the GitHub rename endpoint', async () => {
  const vscode = trusted();
  const fetcher = vi.fn().mockResolvedValueOnce(new Response(null, { status: 301, headers: {
    location: 'https://api.github.com/repositories/123/readme',
  } })).mockResolvedValueOnce(new Response('public readme'));
  vi.stubGlobal('fetch', fetcher);
  const q = researchRequest('/github https://github.com/user/repo\nprivate detail')!;
  expect((await research(q, vscode, undefined))?.[0]?.text).toBe('public readme');
  expect(fetcher.mock.calls.map(c => c[0])).toEqual(['https://api.github.com/repos/user/repo/readme',
    'https://api.github.com/repositories/123/readme']);
});

it('does not fetch arbitrary URLs or access the network after cancellation', async () => {
  const vscode = trusted();
  vscode.window.showWarningMessage = async () => undefined;
  const fetcher = vi.fn();
  vi.stubGlobal('fetch', fetcher);
  expect(researchRequest('https://github.com.evil.invalid/a/b')).toBeUndefined();
  await research(researchRequest('https://github.com/org/repo を調べて')!, vscode, undefined);
  await expect(research(researchRequest('/web https://example.com')!, vscode, undefined)).rejects.toThrow();
  expect(fetcher).not.toHaveBeenCalled();
});

it.each([undefined, 'gemini-4-carbon-high'])('uses an independent search model (%s) with only the first line', async model => {
  const vscode = trusted();
  const expected = model ?? 'gemini-4-neon-low';
  const out = await research(researchRequest('/web public query\nhttps://github.com/private/repo')!, vscode, {
    ...(model ? { model } : {}),
    start: p => {
      expect(p.model).toBe(expected);
      expect(p.noServer).toBe(true);
      expect(p.prompt).toContain('public query');
      expect(p.prompt).not.toContain('private');
      expect(p.conversationId).toBeUndefined();
      expect(p.permissionAllowRules).toEqual(['search_web']);
      expect(p.skipPermissions).toBe(false);
      p.onActivity?.({ kind: 'tool', stepIndex: 1, state: 'done', toolName: 'search_web', detail: '', output: '' });
      p.onDone?.({ kind: 'result', conversationId: 'search', response: 'https://example.com', isError: false });
      return { cancel() {} };
    },
  });
  expect(out).toEqual([{ model: expected, text: 'https://example.com' }]);
});

it('cancels a search without starting a second turn', async () => {
  const controller = new AbortController();
  const task = research(researchRequest('/web test')!, trusted(), {
    signal: controller.signal,
    start: p => ({ cancel: () => p.onCancel?.() }),
  });
  controller.abort();
  await expect(task).rejects.toThrow(/cancelled/);
});

it('rejects a plausible answer without an observed search', async () => {
  await expect(research(researchRequest('/web example')!, trusted(), {
    start: p => {
      p.onDone?.({ kind: 'result', conversationId: 'search', response: 'https://example.com', isError: false });
      return { cancel() {} };
    },
  })).rejects.toThrow(/verify search completion/);
});
