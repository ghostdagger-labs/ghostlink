// Resolve only built outputs. No workspace aliases, framework peers, native SDKs or registry access.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import ts from 'typescript';

const cwd = mkdtempSync(join(tmpdir(), 'ghostlink-desktop-consumer-'));
try {
  for (const [pkg, allowed] of [
    ['core', ['qrcode', '@zxing/browser', '@zxing/library']],
    ['desktop', ['@ghostdagger/ghostlink-core']],
  ]) {
    const from = resolve(import.meta.dirname, '../../packages/ghostlink-' + pkg);
    const to = join(cwd, 'node_modules/@ghostdagger/ghostlink-' + pkg);
    cpSync(join(from, 'dist'), join(to, 'dist'), { recursive: true });
    cpSync(join(from, 'package.json'), join(to, 'package.json'));
    if (pkg === 'desktop') {
      cpSync(join(from, 'electron'), join(to, 'electron'), { recursive: true });
      const manifest = JSON.parse(readFileSync(join(to, 'package.json'), 'utf8'));
      assert.equal(manifest.private, true);
      assert.deepEqual(Object.keys(manifest.exports).sort(), ['.', './electron', './electron/main', './electron/preload', './tauri']);
      for (const path of ['./electron/main', './electron/preload']) {
        assert.deepEqual(Object.keys(manifest.exports[path]), ['node'], 'Privileged exports must stay out of browser builds.');
      }
      const preload = readFileSync(join(to, 'electron/preload.cjs'), 'utf8');
      assert.deepEqual(ts.preProcessFile(preload, true, true).importedFiles.map(file => file.fileName), ['electron']);
    }
    // Check lazy and static imports in every emitted chunk, including paths SSR never executes.
    const dist = join(to, 'dist');
    for (const file of readdirSync(dist, { recursive: true }).filter(file => /\.[cm]?js$/.test(file))) {
      const source = readFileSync(join(dist, file), 'utf8');
      for (const { fileName } of ts.preProcessFile(source, true, true).importedFiles) {
        assert.ok(allowed.includes(fileName) || /^\.\/[\w-]+\.[cm]?js$/.test(fileName),
          `Unexpected renderer dependency in ${pkg}/${file}: ${fileName}`);
      }
    }
  }

  writeFileSync(join(cwd, 'consumer.mts'), `
import { createGhostlink, type GhostlinkClient, type AuthSession } from '@ghostdagger/ghostlink-core';
import * as desktop from '@ghostdagger/ghostlink-desktop';
import { createTauriClient } from '@ghostdagger/ghostlink-desktop/tauri';
import { createElectronClient } from '@ghostdagger/ghostlink-desktop/electron';

if (desktop.createTauriClient !== createTauriClient || desktop.createElectronClient !== createElectronClient) {
  throw new Error('Root and subpath factories disagree.');
}
const clients: GhostlinkClient[] = [
  createGhostlink({ app: { name: 'Consumer', url: 'https://app.example' }, adapters: [] }),
  createTauriClient(), createElectronClient({ restoreOnAttach: false }),
];
if (clients.map(client => client.runtime).join() !== 'web,tauri,electron') throw new Error('Wrong runtime.');
for (const client of clients) {
  const release = client.attach();
  if (client.getSnapshot().initialization !== 'idle') throw new Error('Unexpected SSR activity.');
  release();
  client.destroy();
}

const noop = async () => null;
const bridge = { login: noop, session: noop, cancel: noop, copyLink: noop, logout: noop };
const custom: desktop.DesktopController = desktop.createDesktopClient({
  ...bridge, capabilities: async () => ({ protocolVersion: 1, accountPayments: false, guestPayments: false }),
});
if ((await custom.checkCapabilities()).protocolVersion !== 1) throw new Error('Wrong host protocol.');
custom.destroy();

// The original imperative factories support login-only hosts without capability negotiation.
Object.assign(globalThis, { window: { ghostlinkDesktop: bridge, __TAURI__: { core: { invoke: noop, Channel: class {} } } } });
const legacy: desktop.DesktopClient[] = [
  desktop.createGhostlinkDesktop(bridge), desktop.createTauriDesktopClient(), desktop.createElectronDesktopClient(),
];
for (const client of legacy) {
  const session: Readonly<AuthSession> | null = await client.restoreSession();
  if (session !== null) throw new Error('Unexpected restored session.');
}
`);
  writeFileSync(join(cwd, 'main.mts'), `
import { bindElectronHost, helperName, type ElectronHostOptions } from '@ghostdagger/ghostlink-desktop/electron/main';
import type {} from '@ghostdagger/ghostlink-desktop/electron/preload';
const bind: (options: ElectronHostOptions) => () => void = bindElectronHost;
if (typeof bind !== 'function' || !helperName.startsWith('ghostlink-electron-host')) throw new Error('Missing host exports.');
if (!import.meta.resolve('@ghostdagger/ghostlink-desktop/electron/preload').endsWith('/preload.cjs')) throw new Error('Missing preload.');
`);
  writeFileSync(join(cwd, 'main.cjs'), `
const assert = require('node:assert/strict');
const host = require('@ghostdagger/ghostlink-desktop/electron/main');
assert.deepEqual(Object.keys(host).sort(), ['bindElectronHost', 'helperName']);
assert.ok(require.resolve('@ghostdagger/ghostlink-desktop/electron/preload').endsWith('preload.cjs'));
assert.throws(() => require.resolve('@ghostdagger/ghostlink-desktop/electron/host.cjs'), { code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' });
`);
  const run = args => execFileSync(process.execPath, args, { cwd, stdio: 'inherit' });
  run([resolve(import.meta.dirname, '../../node_modules/typescript/bin/tsc'), '--strict', '--noEmit',
    '--module', 'NodeNext', '--moduleResolution', 'NodeNext', '--target', 'ES2022', 'consumer.mts', 'main.mts']);
  run(['consumer.mts']);
  run(['main.mts']);
  run(['main.cjs']);
  console.log('Isolated desktop consumer passed NodeNext type and runtime checks.');
} finally {
  rmSync(cwd, { recursive: true, force: true, maxRetries: 3 });
}
