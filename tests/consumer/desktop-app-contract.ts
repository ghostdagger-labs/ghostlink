// Executed only in a clean consumer of all five archives. No real IPC, account or wallet.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { runInNewContext } from 'node:vm';
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import { createSSRApp, h } from 'vue';
import { renderToString as renderVue } from 'vue/server-renderer';
import { isDesktopClient, type DesktopController } from '@ghostdagger/ghostlink-core';
import { GhostlinkProvider, useDesktopGhostlink as useReact } from '@ghostdagger/ghostlink-react';
import { GhostlinkPlugin, useDesktopGhostlink as useVue } from '@ghostdagger/ghostlink-vue';
import * as desktop from '@ghostdagger/ghostlink-desktop';
import { createTauriClient, type TauriCore } from '@ghostdagger/ghostlink-desktop/tauri';
import { createElectronClient } from '@ghostdagger/ghostlink-desktop/electron';
import { bindElectronHost, helperName, type ElectronHostOptions } from '@ghostdagger/ghostlink-desktop/electron/main';
import type {} from '@ghostdagger/ghostlink-desktop/electron/preload';

const require = createRequire(import.meta.url);
const host = require('@ghostdagger/ghostlink-desktop/electron/main');
assert.deepEqual(Object.keys(host).sort(), ['bindElectronHost', 'helperName']);
assert.equal(host.bindElectronHost, bindElectronHost);
assert.equal(host.helperName, helperName);
assert.throws(() => bindElectronHost({} as ElectronHostOptions), /Electron main process/);
assert.throws(() => require.resolve('@ghostdagger/ghostlink-desktop/electron/host.cjs'), { code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' });

// Exercise the shipped single-file preload against a mock sandbox, including its exposure guard.
const preload = readFileSync(require.resolve('@ghostdagger/ghostlink-desktop/electron/preload'), 'utf8');
const calls: unknown[][] = [];
const flags = { protocolVersion: 1, accountPayments: false, guestPayments: true };
function respond(name: string, ...args: unknown[]) {
  calls.push([name, ...args]);
  switch (name) {
    case 'plugin:ghostlink|desktop_capabilities':
    case 'ghostlink:capabilities': return flags;
    case 'plugin:ghostlink|guest_payment_status':
    case 'ghostlink:guestPaymentStatus': return { payment: null };
    case 'plugin:ghostlink|session':
    case 'ghostlink:session':
    case 'session': return null;
    default: throw new Error('Unexpected host method');
  }
}
function executePreload(sandboxed: boolean) {
  let exposed: object | undefined;
  runInNewContext(preload, {
    process: { isMainFrame: true, contextIsolated: true, sandboxed, argv: [] },
    require(id: string) {
      assert.equal(id, 'electron');
      return {
        contextBridge: { exposeInMainWorld(key: string, api: object) {
          assert.equal(key, 'ghostlinkDesktop');
          exposed = api;
        } },
        ipcRenderer: { invoke: async (name: string, ...args: unknown[]) => ({ value: respond(name, ...args) }) },
      };
    },
  });
  return exposed;
}
assert.equal(executePreload(false), undefined);
const bridge = executePreload(true);
assert.ok(bridge);
assert.deepEqual(Object.keys(bridge).sort(), [
  'configuration', 'capabilities', 'session', 'logout', 'login', 'cancel', 'copyLink',
  'startPayment', 'paymentStatus', 'copyPaymentLink', 'startGuestPayment', 'guestPaymentStatus', 'copyGuestPaymentLink',
].sort());
const core: TauriCore = {
  async invoke(name, args) { return args ? respond(name, args) : respond(name); },
  Channel: class { onmessage = (_value: unknown) => {}; },
};
assert.equal(desktop.createTauriClient, createTauriClient);
assert.equal(desktop.createElectronClient, createElectronClient);
const clients: DesktopController[] = [
  createTauriClient({ core, plugin: true, restoreOnAttach: false }),
  createElectronClient({ restoreOnAttach: false }),
];
for (const client of clients) {
  assert.ok(isDesktopClient(client));
  function ReactState() {
    const state = useReact();
    assert.equal(state.client, client);
    return createElement('p', null, state.snapshot.initialization);
  }
  const vue = createSSRApp({ setup() {
    const state = useVue();
    assert.equal(state.client, client);
    return () => h('p', state.snapshot.value.initialization);
  } }).use(GhostlinkPlugin, client);
  assert.equal(renderToString(createElement(GhostlinkProvider, { client, children: createElement(ReactState) })), '<p>idle</p>');
  assert.equal(await renderVue(vue), '<p>idle</p>');
}
assert.deepEqual(calls, [], 'Server rendering invoked a native command');
Object.assign(globalThis, { window: Object.assign(new EventTarget(), { ghostlinkDesktop: bridge }) });
for (const client of clients) {
  const release = client.attach();
  assert.equal((await client.checkCapabilities()).guestPayments, true);
  assert.equal(await client.guestPaymentStatus('order-1'), null);
  assert.equal(client.getSnapshot().initialization, 'idle');
  await assert.rejects(client.startGuestPayment('../order'), { desktopCode: 'INVALID_ORDER' });
  await client.restoreSession();
  assert.equal(client.getSnapshot().initialization, 'ready');
  assert.equal(client.getSnapshot().session, null);
  release();
  client.destroy();
}
// The legacy imperative API still works without capability negotiation or the plugin prefix.
assert.equal(await desktop.createTauriDesktopClient({ core }).restoreSession(), null);
assert.equal(await desktop.createElectronDesktopClient().restoreSession(), null);
assert.deepEqual(calls, [
  ['plugin:ghostlink|desktop_capabilities'], ['plugin:ghostlink|guest_payment_status', { orderId: 'order-1' }],
  ['plugin:ghostlink|session'], ['ghostlink:capabilities'], ['ghostlink:guestPaymentStatus', 'order-1'],
  ['ghostlink:session'], ['session'], ['ghostlink:session'],
]);
console.log('Installed Tauri and Electron clients, sandbox preload, Vue and React providers and legacy IPC passed.');
