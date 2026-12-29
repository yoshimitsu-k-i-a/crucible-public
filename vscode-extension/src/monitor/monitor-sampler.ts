import { readOrchestratorDbFingerprint } from '../orchestration/orchestrator-autodrain.js';
import type { Disposable } from '../shared/vscode-api.js';

/** Lives with the extension, independent of chat, cockpit visibility and queue execution. */
export function startMonitorSampler(
  getTrustedRoot: () => string | undefined,
  sample: (root: string) => Promise<string>,
): Disposable {
  let pending = false;
  let idle: { root: string; fingerprint: string; until: number } | undefined;
  async function tick(): Promise<void> {
    if (pending) return;
    const root = getTrustedRoot();
    const fingerprint = root && readOrchestratorDbFingerprint(root);
    if (!root || !fingerprint) { idle = undefined; return; }
    if (idle?.root === root && idle.fingerprint === fingerprint && Date.now() < idle.until) return;
    pending = true;
    idle = undefined;
    try {
      const state = await sample(root);
      // Use the pre-query fingerprint so a new span during sampling wakes the next tick.
      // Recheck even a quiet DB occasionally for history expiry.
      if (state === 'no-roots') {
        idle = { root, fingerprint, until: Date.now() + 3_600_000 };
      }
    } catch {
      // A transient CLI/DB failure is a gap. Retry without affecting work in the queue.
    } finally {
      pending = false;
    }
  }
  void tick();
  const timer = setInterval(() => void tick(), 15_000);
  timer.unref();
  return { dispose: () => clearInterval(timer) };
}
