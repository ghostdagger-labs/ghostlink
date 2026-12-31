'use strict';
const { app, Menu } = require('electron');
const { join } = require('node:path');
const { startNative } = require('./bridge.cjs');
const { createWindow } = require('./window.cjs');

let token = process.env.GHOSTLINK_GUEST_TOKEN;
delete process.env.GHOSTLINK_GUEST_TOKEN;
const binary = join(__dirname, 'native/target/debug/ghostlink-electron-host' + (process.platform === 'win32' ? '.exe' : ''));
if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('window-all-closed', () => app.quit());
  app.whenReady().then(async () => {
    Menu.setApplicationMenu(null);
    const native = startNative(binary, token);
    token = undefined;
    try { await createWindow(native); }
    catch { native.close(); throw new Error(); }
  }).catch(() => {
    console.error('Could not open Ghostlink Desktop. Check the native build, configuration and bundled UI.');
    app.exit(1);
  });
}
