import * as fs from 'node:fs';
import * as path from 'node:path';

/** Atomically writes UTF-8 content via a same-directory temp file and rename (with Windows fallback). */
export function writeFileAtomic(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}-${Math.random().toString(36).slice(2, 10)}.tmp`;
  fs.writeFileSync(tmp, content, 'utf8');
  try {
    try { fs.renameSync(tmp, filePath); } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException).code;
      if (process.platform === 'win32' && (code === 'EPERM' || code === 'EACCES')) fs.copyFileSync(tmp, filePath); else throw err;
    }
  } finally { try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch { /* ignore */ } }
}
