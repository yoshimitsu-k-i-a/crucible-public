import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG, loadConfig } from '../../../src/config.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crucible-dash-cfg-'));
  tempDirs.push(dir);
  return dir;
}

function writeConfig(dir: string, data: unknown): void {
  fs.writeFileSync(path.join(dir, 'crucible.config.json'), JSON.stringify(data));
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('dashboard config & validation', () => {
  it('preserves backward compatibility when dashboard is omitted, validates dashboard.port, and ignores legacy dashboard.links', () => {
    const dir = makeTempDir();

    const absent = loadConfig(dir, {});
    expect(absent.dashboard).toBeUndefined();
    expect('dashboard' in absent).toBe(false);
    expect(Object.keys(absent)).toEqual(Object.keys(DEFAULT_CONFIG));

    writeConfig(dir, {});
    const emptyCfg = loadConfig(dir, {});
    expect(emptyCfg.dashboard).toBeUndefined();
    expect('dashboard' in emptyCfg).toBe(false);
    expect(Object.keys(emptyCfg)).toEqual(Object.keys(DEFAULT_CONFIG));

    for (const port of [0, 1024, 4310, 65535]) {
      writeConfig(dir, { dashboard: { port } });
      expect(loadConfig(dir).dashboard).toEqual({ port });
    }

    writeConfig(dir, {
      dashboard: {
        port: 4310,
        links: [
          { id: 'legacy-app', label: 'Legacy', url: 'javascript:alert(1)', healthPath: '/../bad' },
        ],
      },
    });
    const legacyLoaded = loadConfig(dir);
    expect(legacyLoaded.dashboard).toEqual({ port: 4310 });
    expect('links' in legacyLoaded.dashboard!).toBe(false);
  });

  it('rejects invalid dashboard configs deterministically', () => {
    const dir = makeTempDir();
    const badConfigs: unknown[] = [
      { dashboard: 'bad' },
      { dashboard: [] },
      { dashboard: null },
      { dashboard: { port: -1 } },
      { dashboard: { port: 1 } },
      { dashboard: { port: 80 } },
      { dashboard: { port: 1023 } },
      { dashboard: { port: 65536 } },
      { dashboard: { port: 3.14 } },
      { dashboard: { port: '4310' } },
    ];

    for (const bad of badConfigs) {
      writeConfig(dir, bad);
      expect(() => loadConfig(dir)).toThrow();
    }
  });
});
