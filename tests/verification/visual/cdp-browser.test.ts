import { createHash } from 'node:crypto';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Duplex } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CdpBrowserDriver,
  CdpSessionClient,
  discoverCdpWebSocketUrl,
  findBrowserExecutable,
} from '../../../src/verification/visual/cdp-browser.js';
import { normalizeWinPath } from '../../../src/config.js';
import { cleanupTempDirs } from '../../helpers/git-repo-fixture.js';

const SAMPLE_PNG_BASE64 = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13]).toString('base64');

function encodeWsFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length;
  if (len < 126) return Buffer.concat([Buffer.from([0x80 | opcode, len]), payload]);
  if (len < 65536) {
    const hdr = Buffer.alloc(4);
    hdr[0] = 0x80 | opcode;
    hdr[1] = 126;
    hdr.writeUInt16BE(len, 2);
    return Buffer.concat([hdr, payload]);
  }
  const hdr = Buffer.alloc(10);
  hdr[0] = 0x80 | opcode;
  hdr[1] = 127;
  hdr.writeBigUInt64BE(BigInt(len), 2);
  return Buffer.concat([hdr, payload]);
}

function tryDecodeWsFrame(buf: Buffer): { opcode: number; payload: Buffer; consumed: number } | null {
  if (buf.length < 2) return null;
  const opcode = buf[0]! & 0x0f;
  const masked = (buf[1]! & 0x80) !== 0;
  let payloadLen = buf[1]! & 0x7f;
  let offset = 2;
  if (payloadLen === 126) {
    if (buf.length < 4) return null;
    payloadLen = buf.readUInt16BE(2);
    offset = 4;
  } else if (payloadLen === 127) {
    if (buf.length < 10) return null;
    payloadLen = Number(buf.readBigUInt64BE(2));
    offset = 10;
  }
  const maskLen = masked ? 4 : 0;
  if (buf.length < offset + maskLen + payloadLen) return null;
  const payload = Buffer.allocUnsafe(payloadLen);
  if (masked) {
    const mask = buf.subarray(offset, offset + 4);
    const dataOffset = offset + 4;
    for (let i = 0; i < payloadLen; i += 1) payload[i] = buf[dataOffset + i]! ^ mask[i % 4]!;
  } else {
    buf.copy(payload, 0, offset, offset + payloadLen);
  }
  return { opcode, payload, consumed: offset + maskLen + payloadLen };
}

interface MockCdpServer {
  httpUrl: string;
  wsUrl: string;
  methods: string[];
  getCloseCount: () => number;
  close: () => Promise<void>;
}

async function startMockCdpServer(): Promise<MockCdpServer> {
  const methods: string[] = [];
  const sockets = new Set<Duplex>();
  let closeCount = 0;
  let currentUrl = 'about:blank';

  const server = http.createServer((req, res) => {
    const addr = server.address();
    const port = addr && typeof addr === 'object' ? addr.port : 0;
    if (req.url === '/json/list') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify([{ id: 'page-1', type: 'page', webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/page-1` }]));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  server.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key'];
    if (typeof key !== 'string') { socket.destroy(); return; }
    const accept = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    sockets.add(socket);
    let buffer = Buffer.alloc(0);

    const sendJson = (obj: Record<string, unknown>): void => {
      if (!socket.destroyed) socket.write(encodeWsFrame(0x1, Buffer.from(JSON.stringify(obj), 'utf8')));
    };

    let socketClosed = false;
    const markClosed = (): void => { if (!socketClosed) { socketClosed = true; closeCount += 1; } };
    socket.on('close', () => { sockets.delete(socket); markClosed(); });
    socket.on('data', (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      while (true) {
        const frame = tryDecodeWsFrame(buffer);
        if (!frame) break;
        buffer = buffer.subarray(frame.consumed);
        if (frame.opcode === 0x8) {
          markClosed();
          if (!socket.destroyed) socket.write(encodeWsFrame(0x8, Buffer.alloc(0)));
          socket.end();
          continue;
        }
        if (frame.opcode === 0x9) {
          if (!socket.destroyed) socket.write(encodeWsFrame(0xa, frame.payload));
          continue;
        }
        if (frame.opcode !== 0x1) continue;

        const reqMsg = JSON.parse(frame.payload.toString('utf8')) as { id: number; method: string; params?: Record<string, unknown> };
        methods.push(reqMsg.method);
        if (reqMsg.method === 'Page.navigate') {
          currentUrl = String(reqMsg.params?.['url'] ?? 'about:blank');
          sendJson({ id: reqMsg.id, result: { frameId: 'frame-1' } });
          if (currentUrl.includes('with-errors')) {
            sendJson({ method: 'Runtime.consoleAPICalled', params: { type: 'error', args: [{ type: 'string', value: 'Mock console boom' }] } });
            sendJson({ method: 'Runtime.exceptionThrown', params: { exceptionDetails: { text: 'Uncaught ReferenceError', lineNumber: 42 } } });
          }
          sendJson({ method: 'Page.loadEventFired', params: { timestamp: Date.now() / 1000 } });
        } else if (reqMsg.method === 'Page.captureScreenshot') {
          sendJson({ id: reqMsg.id, result: { data: SAMPLE_PNG_BASE64 } });
        } else if (reqMsg.method === 'Runtime.evaluate') {
          const expr = String(reqMsg.params?.['expression'] ?? '');
          if (expr.includes('document.title')) {
            sendJson({ id: reqMsg.id, result: { result: { type: 'object', value: { title: 'Mock App', url: currentUrl } } } });
          } else {
            sendJson({ id: reqMsg.id, result: { result: { type: 'string', value: 'eval-ok' } } });
          }
        } else {
          sendJson({ id: reqMsg.id, result: {} });
        }
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const port = addr && typeof addr === 'object' ? addr.port : 0;

  return {
    httpUrl: `http://127.0.0.1:${port}`,
    wsUrl: `ws://127.0.0.1:${port}/devtools/page/page-1`,
    methods,
    getCloseCount: () => closeCount,
    close: async () => {
      for (const s of sockets) { try { s.destroy(); } catch { /* ignore */ } }
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

const tempDirs: string[] = [];
afterEach(() => cleanupTempDirs(tempDirs));

describe('findBrowserExecutable and CdpBrowserDriver', () => {
  it('probes CRUCIBLE_BROWSER_PATH override and platform paths without throwing', () => {
    const fakeExe = path.join(os.tmpdir(), 'fake-chrome.exe');
    expect(findBrowserExecutable({
      env: { CRUCIBLE_BROWSER_PATH: fakeExe },
      existsSync: (p) => p === fakeExe,
    })).toBe(normalizeWinPath(fakeExe));
    expect(findBrowserExecutable({
      env: { CRUCIBLE_BROWSER_PATH: '/nonexistent/browser' },
      existsSync: () => false,
    })).toBeNull();
    expect(findBrowserExecutable({
      env: {},
      platform: 'linux',
      existsSync: (p) => p === '/usr/bin/google-chrome',
    })).toBe('/usr/bin/google-chrome');
  });

  it('CdpBrowserDriver.withSession executes navigation, evaluate, screenshot, error capture, and tears down cleanly in finally', async () => {
    const srv = await startMockCdpServer();
    try {
      const driver = new CdpBrowserDriver({ wsEndpoint: srv.wsUrl, loadWaitMs: 200 });
      const shot = await driver.withSession(async ({ client, driver: d }) => {
        await d.setViewport(1280, 720, {}, client);
        await d.navigate('http://127.0.0.1:4000/app?with-errors=1', {}, client);
        expect(client.consoleErrors).toEqual(['Mock console boom']);
        expect(client.pageErrors.some((e) => e.includes('Uncaught ReferenceError'))).toBe(true);
        const val = await d.evaluateJson<string>('1 + 1', {}, client);
        expect(val).toBe('eval-ok');
        return d.captureScreenshot({}, client);
      });
      expect(shot.length).toBeGreaterThan(0);
      expect(srv.methods).toContain('Page.captureScreenshot');
      expect(srv.getCloseCount()).toBe(1);

      const httpDriver = new CdpBrowserDriver({ debugHttpUrl: srv.httpUrl, loadWaitMs: 200 });
      await expect(httpDriver.withSession(async () => {
        throw new Error('boom inside session');
      })).rejects.toThrow(/boom inside session/);
      expect(srv.getCloseCount()).toBe(2);
    } finally {
      await srv.close();
    }
  });

  it('CdpSessionClient rejects pending calls when closed', async () => {
    const srv = await startMockCdpServer();
    try {
      const client = await CdpSessionClient.connect(srv.wsUrl);
      expect(await client.send('Page.enable')).toEqual({});
      await client.close();
      await expect(client.send('Runtime.enable')).rejects.toThrow(/not open/i);
    } finally {
      await srv.close();
    }
  });

  it('discoverCdpWebSocketUrl polls past empty and non-page targets and ignores /json/version', async () => {
    let listCalls = 0;
    let versionCalls = 0;
    const pageWsUrl = 'ws://127.0.0.1:9222/devtools/page/ready-1';
    const server = http.createServer((req, res) => {
      if (req.url === '/json/version') {
        versionCalls += 1;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/browser/br-1' }));
        return;
      }
      if (req.url === '/json/list') {
        listCalls += 1;
        res.writeHead(200, { 'content-type': 'application/json' });
        if (listCalls === 1) {
          res.end(JSON.stringify([]));
        } else if (listCalls === 2) {
          res.end(JSON.stringify([
            { id: 'sw-1', type: 'service_worker', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/sw-1' },
            { id: 'br-1', type: 'browser', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/browser/br-1' },
            { id: 'if-1', type: 'iframe', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/if-1' },
          ]));
        } else {
          res.end(JSON.stringify([
            { id: 'sw-1', type: 'service_worker', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/sw-1' },
            { id: 'p-1', type: 'page', webSocketDebuggerUrl: pageWsUrl },
          ]));
        }
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const addr = server.address();
      const port = addr && typeof addr === 'object' ? addr.port : 0;
      const wsUrl = await discoverCdpWebSocketUrl(`http://127.0.0.1:${port}`, 3_000);
      expect(wsUrl).toBe(pageWsUrl);
      expect(listCalls).toBe(3);
      expect(versionCalls).toBe(0);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('discoverCdpWebSocketUrl times out with diagnostic message when no page target appears', async () => {
    const server = http.createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      if (req.url === '/json/version') {
        res.end(JSON.stringify({ webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/browser/br-1' }));
        return;
      }
      res.end(JSON.stringify([
        { id: 'sw-1', type: 'service_worker', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/sw-1' },
      ]));
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const addr = server.address();
      const port = addr && typeof addr === 'object' ? addr.port : 0;
      await expect(discoverCdpWebSocketUrl(`http://127.0.0.1:${port}`, 250))
        .rejects.toThrow(/Timed out discovering CDP WebSocket URL.*no page target in \/json\/list/);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
