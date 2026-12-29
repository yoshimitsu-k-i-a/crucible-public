import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { expect, it, vi } from 'vitest';
import { startAgyTurn } from '../../../vscode-extension/src/chat/chat-runner.js';

it('stops the consultation and its child without waiting for inherited pipe closure', async () => {
  let parent!: ReturnType<typeof spawn>;
  let descendant = 0;
  const onCancel = vi.fn(), onDone = vi.fn(), onError = vi.fn();
  const turn = startAgyTurn({
    executablePath: process.execPath, repoRoot: process.cwd(), prompt: 'test', model: 'test',
    onCancel, onDone, onError,
    spawnImpl: ((_cmd, _args, opts) => {
      parent = spawn(process.execPath, ['-e', [
        "const child = require('child_process').spawn(process.execPath, ['-e', 'setTimeout(()=>{}, 12000)'], {stdio:'inherit', windowsHide:true});",
        'console.log(child.pid);',
      ].join('\n')], opts ?? {});
      return parent;
    }) as typeof spawn,
  });
  try {
    const [data] = await once(parent.stdout!, 'data');
    descendant = Number(String(data).trim());
    expect(descendant).toBeGreaterThan(0);
    const closed = once(parent, 'close');
    turn.cancel();
    turn.cancel();
    expect(onCancel).toHaveBeenCalledTimes(1);
    await closed;
    expect(() => process.kill(descendant, 0)).toThrow();
    expect(onError).not.toHaveBeenCalled();
    expect(onDone).not.toHaveBeenCalled();
  } finally {
    if (parent.exitCode == null && parent.signalCode == null) parent.kill();
  }
}, 8000);
