import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { buildConsultationPrompt, createSession } from '../../../vscode-extension/src/chat/chat-store.js';

it.each([[true, false], [false, false], [false, true]] as const)(
  'keeps PdM between the human and O on fresh=%s and reminder=%s turns', (fresh, reminder) => {
    const root = mkdtempSync(join(tmpdir(), 'crucible-pdm-chat-'));
    try {
      const session = createSession(root, 'Product discussion');
      const prompt = buildConsultationPrompt(root, session, '続けてください', fresh, '', {
        orchestratorMode: true, includeRoleReminder: reminder,
      });
      expect(prompt).toContain('Product Manager (PdM)');
      expect(prompt).toContain('structured crucible-coord');
      expect(prompt).toContain('Respond to PdM Decision Request');
      expect(prompt).not.toContain('coord_record_human_decision');
      expect(prompt).not.toContain('single Crucible Coordinator');
      expect(prompt).toContain('続けてください');
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
