import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { listPackage } from '@electron/asar';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import protocol from '../src/protocol.cjs';

const mac = process.platform === 'darwin';
const folder = path.resolve(process.env.DUET_PACKAGE_DIR || `release/WhatsApp-Duet-${process.platform}-${process.arch}`);
const bundle = path.join(folder, 'WhatsApp-Duet.app');
const resources = mac ? path.join(bundle, 'Contents/Resources') : path.join(folder, 'resources');
const executable = mac ? path.join(bundle, 'Contents/MacOS/WhatsApp-Duet') : path.join(folder, 'WhatsApp-Duet.exe');
const files = listPackage(path.join(resources, 'app.asar'));
for (const icon of ['duet-orbit.svg', 'duet-orbit.png']) {
  assert(files.some(file => file.replaceAll('\\', '/') === `/assets/${icon}`), `Packaged app is missing ${icon}`);
}
if (mac) {
  const header = fs.readFileSync(executable).subarray(0, 8);
  assert.equal(header.readUInt32LE(0), 0xfeedfacf, 'Expected a native 64-bit Mach-O executable');
  assert.equal(header.readUInt32LE(4), process.arch === 'arm64' ? 0x0100000c : 0x01000007, 'Executable must match the host architecture');
  execFileSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', bundle], { stdio: 'inherit' });
  const plist = JSON.parse(execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', path.join(bundle, 'Contents/Info.plist')], { encoding: 'utf8' }));
  assert(plist.NSCameraUsageDescription && plist.NSMicrophoneUsageDescription, 'Camera and microphone usage descriptions required');
  assert.equal(plist.CFBundleIdentifier, 'local.whatsapp.duet');
  assert(fs.readFileSync(path.join(resources, `${path.parse(plist.CFBundleIconFile).name}.icns`)).subarray(0, 4).equals(Buffer.from('icns')), 'Expected a bundled macOS icon');
}
assert(!files.some(p => /^[/\\]\.duet-data([/\\]|$)/.test(p)), 'Private session files must not be packaged');
assert(!files.some(p => /^[/\\]node_modules[/\\]electron([/\\]|$)/.test(p)), 'Development Electron package must not be shipped');
const client = new Client({ name: 'packaged-duet-test', version: '1.0' });
const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'duet-mcp-'));
fs.writeFileSync(path.join(temporary, 'settings.json'), JSON.stringify({ agentEnabled: [false] }));
try {
  try {
    await client.connect(new StdioClientTransport({ command: executable, args: [path.join(resources, 'app.asar/src/mcp.mjs')], env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', DUET_DISCOVERY: path.join(temporary, 'agent-connection.json') } }));
  } catch (error) {
    // Windows 11 Smart App Control blocks unsigned executables it has no reputation for,
    // which includes every freshly packaged Duet build. Node only reports "spawn UNKNOWN".
    if (process.platform === 'win32' && ['UNKNOWN', 'EPERM', 'EACCES'].includes(error.code)) {
      throw new Error(`Windows refused to start ${executable} (spawn ${error.code}). On Windows 11 this is usually Smart App Control blocking the unsigned build: check Windows Security > App & browser control > Smart App Control. See "Windows 11 with Smart App Control" in README.md to run Duet from source instead.`, { cause: error });
    }
    throw error;
  }
  const tools = await client.listTools();
  assert.deepEqual(tools.tools.map(tool => tool.name).sort(), protocol.definitions.map(tool => tool.name).sort());
  assert.match(client.getInstructions(), /FULL ACCESS kill switch/);
  const result = await client.callTool({ name: 'list_accounts', arguments: {} });
  assert.equal(result.isError, undefined, 'Disabled-account metadata remains readable without starting Duet');
  const accounts = JSON.parse(result.content[0].text);
  assert.deepEqual(accounts.map(({ id, agentEnabled }) => ({ id, agentEnabled })), [{ id: 'a', agentEnabled: false }]);
  console.log(`Packaged MCP handshake passed with ${tools.tools.length} tools, global instructions, and one disabled account in an isolated profile. Private session data excluded.`);
} finally { await client.close(); fs.rmSync(temporary, { recursive: true, force: true }); }
