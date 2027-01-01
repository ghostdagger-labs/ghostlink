'use strict';
const { app, Menu } = require('electron');
const { createHash } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { bindElectronHost, helperName } = require('./bridge.cjs');
const { createWindow } = require('./window.cjs');

const checkPackage = app.isPackaged && app.commandLine.hasSwitch('check-desktop-package');
let token = checkPackage ? undefined : process.env.GHOSTLINK_GUEST_TOKEN;
delete process.env.GHOSTLINK_GUEST_TOKEN;
if (!app.requestSingleInstanceLock()) app.exit(checkPackage ? 1 : 0);
else {
  app.on('window-all-closed', () => { if (!checkPackage) app.quit(); });
  app.whenReady().then(async () => {
    Menu.setApplicationMenu(null);
    const resourcesPath = app.isPackaged ? process.resourcesPath : join(__dirname, 'native/target/debug');
    // Only local development builds may derive the digest at startup.
    const helperSha256 = app.isPackaged ? require('./package.json').helperSha256
      : createHash('sha256').update(readFileSync(join(resourcesPath, helperName))).digest('hex');
    function connect(options) {
      try {
        return bindElectronHost({ ...options, resourcesPath, helperSha256, guestToken: token, enableAccountCheck: true });
      } finally { token = undefined; }
    }
    if (checkPackage) await checkInstallation(connect);
    else await createWindow(connect);
  }).catch(() => {
    console.error('Could not open Ghostlink Desktop. Check the native build, configuration and bundled UI.');
    app.exit(1);
  });
}

// Check the installed renderer, preload and release helper together without
// allowing a session lookup, credential access, network call or wallet action.
async function checkInstallation(connect) {
  app.dock?.hide();
  const expected = require('./package.json');
  const ready = Promise.withResolvers();
  const deadline = setTimeout(() => ready.resolve(false), 15_000);
  const channel = 'ghostlink:configuration';
  const win = await createWindow(({ ipcMain, ...options }) => connect({
    ...options,
    ipcMain: {
      handle(name, listener) {
        if (name !== channel) return;
        ipcMain.handle(name, async (...args) => {
          const response = await listener(...args);
          const config = response.value;
          ready.resolve(config?.origin === expected.origin && config.network === expected.network && !config.guestCheckout);
          return response;
        });
      },
      removeHandler(name) { if (name === channel) ipcMain.removeHandler(name); },
    },
  }), false);
  const valid = await ready.promise;
  clearTimeout(deadline);
  if (!valid || win.isDestroyed()) throw new Error();
  win.destroy();
  app.quit();
}
