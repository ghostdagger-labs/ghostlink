'use strict';
// Sandboxed preload. Do not expose ipcRenderer, Electron event objects or a generic invoke API.
const { contextBridge, ipcRenderer } = require('electron');

async function call(name, ...args) {
  let response;
  try { response = await ipcRenderer.invoke('ghostlink:' + name, ...args); }
  catch { throw 'UNAVAILABLE'; }
  if ('error' in response) throw response.error;
  return response.value;
}

let signingIn = false;
if (process.isMainFrame && process.sandboxed && process.contextIsolated) contextBridge.exposeInMainWorld('ghostlinkDesktop', {
  configuration: () => call('configuration'),
  capabilities: () => call('capabilities'),
  session: () => call('session'),
  // The host and helper must independently opt in to the app's fixed account check.
  ...(process.argv.includes('--ghostlink-account-check') ? { checkApi: () => call('checkApi') } : {}),
  logout: () => call('logout'),
  async login(onWaiting) {
    if (signingIn) throw 'BUSY';
    signingIn = true;
    const waiting = (_event, status) => onWaiting?.(status);
    ipcRenderer.on('ghostlink:waiting', waiting);
    try { return await call('login'); }
    finally {
      ipcRenderer.removeListener('ghostlink:waiting', waiting);
      signingIn = false;
    }
  },
  cancel: () => call('cancel'),
  copyLink: () => call('copyLink'),
  startPayment: orderId => call('startPayment', orderId),
  paymentStatus: orderId => call('paymentStatus', orderId),
  copyPaymentLink: orderId => call('copyPaymentLink', orderId),
  startGuestPayment: orderId => call('startGuestPayment', orderId),
  guestPaymentStatus: orderId => call('guestPaymentStatus', orderId),
  copyGuestPaymentLink: orderId => call('copyGuestPaymentLink', orderId),
});
