import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateRawSync } from 'node:zlib';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EXT_DIR = path.join(REPO_ROOT, 'vscode-extension');
const DISALLOWED_CONTRIBUTES = ['customEditors', 'mcpServerDefinitionProviders'];
const MAX_EXTENSION_LINES = 250;
const ALLOWED_VIEW_CONTAINERS = {
  secondarySidebar: 'crucible-secondary',
};
const ALLOWED_VIEWS = {
  'crucible-secondary': 'crucible.chatViewSecondary',
};

const CRC_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i += 1) {
  let c = i;
  for (let k = 0; k < 8; k += 1) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  CRC_TABLE[i] = c >>> 0;
}

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc = CRC_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function escXml(str) {
  return String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function buildZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of [...entries].sort((a, b) => a.name.localeCompare(b.name))) {
    const nameBuf = Buffer.from(entry.name.replace(/\\/g, '/'), 'utf8');
    const raw = entry.data;
    const compressed = deflateRawSync(raw);
    const crc = crc32(raw);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0x5421, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, nameBuf, compressed);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE((3 << 8) | 20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0x5421, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, nameBuf);

    offset += local.length + nameBuf.length + compressed.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralBuf, eocd]);
}

function* regularFiles(rootDir, baseDir = rootDir) {
  for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
    const abs = path.join(rootDir, entry.name);
    if (entry.isDirectory()) yield* regularFiles(abs, baseDir);
    else if (entry.isFile()) yield path.relative(baseDir, abs).replace(/\\/g, '/');
  }
}

function collectFiles(rootDir) {
  return [...regularFiles(rootDir)].map(name => ({ name, data: fs.readFileSync(path.join(rootDir, name)) }));
}

export function verifyExtensionGuardrails(pkg, distEntry) {
  const rootPkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  const rootVersion = typeof rootPkg.version === 'string' ? rootPkg.version.trim() : '';
  const extVersion = typeof pkg?.version === 'string' ? pkg.version.trim() : '';
  if (!rootVersion || !extVersion || extVersion !== rootVersion) {
    throw new Error(`Version mismatch: vscode-extension/package.json (${extVersion || 'missing'}) must match root package.json (${rootVersion || 'missing'}).`);
  }
  const extSrc = fs.readFileSync(path.join(EXT_DIR, 'src', 'extension.ts'), 'utf8');
  const lines = extSrc.replace(/\r?\n$/, '').split(/\r?\n/).length;
  if (lines > MAX_EXTENSION_LINES) {
    throw new Error(`vscode-extension/src/extension.ts exceeds ${MAX_EXTENSION_LINES} lines (${lines}).`);
  }
  const contributes = pkg.contributes ?? {};
  for (const key of DISALLOWED_CONTRIBUTES) {
    if (key in contributes) throw new Error(`Disallowed contributes.${key} in vscode-extension/package.json.`);
  }
  if ('viewsContainers' in contributes) {
    const vc = contributes.viewsContainers;
    if (!vc || typeof vc !== 'object' || Array.isArray(vc)) {
      throw new Error('contributes.viewsContainers must be an object.');
    }
    const keys = Object.keys(vc);
    if (keys.length === 0) {
      throw new Error('contributes.viewsContainers must declare at least one allowed container.');
    }
    for (const key of keys) {
      if (!Object.prototype.hasOwnProperty.call(ALLOWED_VIEW_CONTAINERS, key)) {
        throw new Error(`Disallowed viewsContainers.${key} in vscode-extension/package.json.`);
      }
      const bar = vc[key];
      const expectedId = ALLOWED_VIEW_CONTAINERS[key];
      if (!Array.isArray(bar) || bar.length !== 1 || bar[0]?.id !== expectedId) {
        throw new Error(`contributes.viewsContainers.${key} must declare only [{ id: "${expectedId}", ... }].`);
      }
    }
  }
  if ('views' in contributes) {
    const views = contributes.views;
    if (!views || typeof views !== 'object' || Array.isArray(views)) {
      throw new Error('contributes.views must be an object.');
    }
    const keys = Object.keys(views);
    if (keys.length === 0) {
      throw new Error('contributes.views must declare at least one allowed view.');
    }
    for (const key of keys) {
      if (!Object.prototype.hasOwnProperty.call(ALLOWED_VIEWS, key)) {
        throw new Error(`Disallowed views.${key} in vscode-extension/package.json.`);
      }
      const list = views[key];
      const expectedId = ALLOWED_VIEWS[key];
      if (!Array.isArray(list) || list.length !== 1 || list[0]?.id !== expectedId || list[0]?.type !== 'webview') {
        throw new Error(`contributes.views.${key} must declare only [{ id: "${expectedId}", type: "webview", ... }].`);
      }
    }
  }
  if (!fs.existsSync(distEntry)) {
    throw new Error(`Compiled extension not found at ${distEntry}. Run "npm run build" first.`);
  }
  const smokeScript = [
    "const Module = require('node:module');",
    'const origLoad = Module._load;',
    'Module._load = function (request) {',
    "  if (request === 'vscode') return { StatusBarAlignment: { Left: 1, Right: 2 }, ViewColumn: { Active: -1, Beside: -2, One: 1, Two: 2 }, Uri: { file: (p) => ({ fsPath: p }) }, window: { registerWebviewViewProvider: () => ({ dispose() {} }) }, workspace: {}, commands: {} };",
    '  return origLoad.apply(this, arguments);',
    '};',
    'const ext = require(process.argv[1]);',
    "if (typeof ext.activate !== 'function' || typeof ext.deactivate !== 'function') throw new Error('Missing activate/deactivate');",
  ].join('\n');
  const smoke = spawnSync(process.execPath, ['-e', smokeScript, distEntry], { encoding: 'utf8', windowsHide: true });
  if (smoke.status !== 0) {
    throw new Error(`CJS smoke test failed: ${(smoke.stderr || smoke.stdout || '').trim()}`);
  }
}

function renderContentTypesXml() {
  return [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">',
    '  <Default Extension=".json" ContentType="application/json"/>',
    '  <Default Extension=".js" ContentType="application/javascript"/>',
    '  <Default Extension=".txt" ContentType="text/plain"/>',
    '  <Default Extension=".md" ContentType="text/markdown"/>',
    '  <Default Extension=".svg" ContentType="image/svg+xml"/>',
    '  <Default Extension=".vsixmanifest" ContentType="text/xml"/>',
    '</Types>',
    '',
  ].join('\n');
}

function renderVsixManifest(pkg) {
  const categories = Array.isArray(pkg.categories) && pkg.categories.length > 0 ? pkg.categories.join(',') : 'Other';
  return [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011" xmlns:d="http://schemas.microsoft.com/developer/vsx-schema-design/2011">',
    '  <Metadata>',
    `    <Identity Language="en-US" Id="${escXml(pkg.name)}" Version="${escXml(pkg.version)}" Publisher="${escXml(pkg.publisher)}" />`,
    `    <DisplayName>${escXml(pkg.displayName || pkg.name)}</DisplayName>`,
    `    <Description xml:space="preserve">${escXml(pkg.description || '')}</Description>`,
    `    <Categories>${escXml(categories)}</Categories>`,
    '    <Properties>',
    `      <Property Id="Microsoft.VisualStudio.Code.Engine" Value="${escXml(pkg.engines?.vscode || '^1.95.0')}" />`,
    '    </Properties>',
    '  </Metadata>',
    '  <Installation>',
    '    <InstallationTarget Id="Microsoft.VisualStudio.Code" />',
    '  </Installation>',
    '  <Dependencies />',
    '  <Assets>',
    '    <Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true" />',
    '    <Asset Type="Microsoft.VisualStudio.Services.Content.Details" Path="extension/README.md" Addressable="true" />',
    '  </Assets>',
    '</PackageManifest>',
    '',
  ].join('\n');
}

// Compile into a private tree so concurrent development builds cannot change the shipped module graph.
function stageCli(extStage, version) {
  const root = path.join(extStage, 'cli');
  const out = path.join(root, 'dist');
  fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'crucible', version, type: 'module', private: true }));
  const run = (args, cwd) => {
    const result = spawnSync(process.execPath, args, { cwd, encoding: 'utf8', windowsHide: true });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error('Bundled CLI check failed: ' + result.stdout + result.stderr);
  };
  run(['node_modules/typescript/bin/tsc', '-p', 'tsconfig.json', '--outDir', out,
    '--declaration', 'false', '--sourceMap', 'false', '--noEmitOnError'], REPO_ROOT);
  // The verifier uses the existing TypeScript dependency at runtime for AST checks.
  const tsDir = path.join('node_modules', 'typescript');
  fs.mkdirSync(path.join(root, tsDir, 'lib'), { recursive: true });
  for (const file of ['package.json', 'lib/typescript.js', 'LICENSE.txt', 'ThirdPartyNoticeText.txt']) {
    fs.copyFileSync(path.join(REPO_ROOT, tsDir, file), path.join(root, tsDir, file));
  }
  run(['--input-type=module', '-e', "await import('./dist/verification/evidence/e2e-runner.js')"], root);
  run(['dist/cli.js', '--help'], root);
  run(['-e', `
    const assert = require('node:assert/strict');
    const { resolveNodeCliArgs } = require('./dist/chat/chat-runner.js');
    assert.equal(resolveNodeCliArgs([]).args[0], require('node:path').resolve('cli/dist/cli.js'));
    assert.equal(resolveNodeCliArgs([], 'custom.js').args[0], 'custom.js');
  `], extStage);
}

export async function packageVsix(options = {}) {
  const pkgPath = path.join(EXT_DIR, 'package.json');
  const readmePath = path.join(EXT_DIR, 'README.md');
  const distDir = path.join(EXT_DIR, 'dist');
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  const distEntry = path.join(EXT_DIR, pkg.main || 'dist/extension.js');
  verifyExtensionGuardrails(pkg, distEntry);

  const vsixPath = path.resolve(
    options.outPath ?? path.join(REPO_ROOT, '.crucible-runtime', 'artifacts', `${pkg.name}-${pkg.version}.vsix`),
  );
  const stageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crucible-vsix-'));
  try {
    const extStage = path.join(stageDir, 'extension');
    const distStage = path.join(extStage, 'dist');
    fs.mkdirSync(distStage, { recursive: true });
    fs.writeFileSync(path.join(stageDir, '[Content_Types].xml'), renderContentTypesXml(), 'utf8');
    fs.writeFileSync(path.join(stageDir, 'extension.vsixmanifest'), renderVsixManifest(pkg), 'utf8');
    fs.copyFileSync(path.join(REPO_ROOT, 'LICENSE'), path.join(extStage, 'LICENSE.txt'));
    fs.copyFileSync(pkgPath, path.join(extStage, 'package.json'));
    fs.copyFileSync(readmePath, path.join(extStage, 'README.md'));
    // Only ship current compiler outputs. TypeScript leaves stale modules after moves.
    const compiled = new Set(regularFiles(distDir));
    for (const source of regularFiles(path.join(EXT_DIR, 'src'))) {
      if (!source.endsWith('.ts') || source.endsWith('.d.ts')) continue;
      const file = source.slice(0, -3) + '.js';
      if (!compiled.has(file)) throw new Error('Missing extension module ' + file + '. Run "npm run build" first.');
      const dest = path.join(distStage, file);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(path.join(distDir, file), dest);
    }
    const mediaDir = path.join(EXT_DIR, 'media');
    if (fs.existsSync(mediaDir)) {
      const mediaStage = path.join(extStage, 'media');
      fs.mkdirSync(mediaStage, { recursive: true });
      for (const file of collectFiles(mediaDir)) {
        const dest = path.join(mediaStage, file.name);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, file.data);
      }
    }
    stageCli(extStage, pkg.version);
    const entries = collectFiles(stageDir);
    fs.mkdirSync(path.dirname(vsixPath), { recursive: true });
    fs.writeFileSync(vsixPath, buildZip(entries));
    return { vsixPath, entryCount: entries.length };
  } finally {
    fs.rmSync(stageDir, { recursive: true, force: true });
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]).toLowerCase() === path.resolve(fileURLToPath(import.meta.url)).toLowerCase();
if (isMain) {
  const args = process.argv.slice(2);
  const outIdx = args.indexOf('--out');
  const outPath = outIdx >= 0 ? args[outIdx + 1] : undefined;
  if (outIdx >= 0 && !outPath) throw new Error('--out requires a file path.');
  const install = args.includes('--install');
  const res = await packageVsix(outPath ? { outPath } : {});
  console.log(`Packaged VSIX (${res.entryCount} entries): ${res.vsixPath}`);
  if (install) {
    const proc = process.platform === 'win32'
      ? spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/c', 'code.cmd', '--install-extension', res.vsixPath, '--force'], { stdio: 'inherit', windowsHide: true })
      : spawnSync('code', ['--install-extension', res.vsixPath, '--force'], { stdio: 'inherit' });
    if (proc.status !== 0) process.exit(proc.status ?? 1);
  }
}
