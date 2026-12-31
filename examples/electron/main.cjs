'use strict';
const { app, Menu } = require('electron');
const { resolveHelper, startNative } = require('./bridge.cjs');
const { createWindow } = require('./window.cjs');

const checkPackage = app.isPackaged && app.commandLine.hasSwitch('check-desktop-package');
let token = checkPackage ? undefined : process.env.GHOSTLINK_GUEST_TOKEN;
delete process.env.GHOSTLINK_GUEST_TOKEN;
if (!app.requestSingleInstanceLock()) app.exit(checkPackage ? 1 : 0);
else {
  app.on('window-all-closed', () => { if (!checkPackage) app.quit(); });
  app.whenReady().then(async () => {
    Menu.setApplicationMenu(null);
    const binary = app.isPackaged
      ? resolveHelper(process.resourcesPath, require('./package.json').helperSha256)
      : resolveHelper();
    const native = startNative(binary, token);
    token = undefined;
    try {
      if (checkPackage) await checkInstallation(native);
      else await createWindow(native);
    }
    catch { native.close(); throw new Error(); }
  }).catch(() => {
    console.error('Could not open Ghostlink Desktop. Check the native build, configuration and bundled UI.');
    app.exit(1);
  });
}

// Check the installed renderer, preload and release helper together without
// allowing a session lookup, credential access, network call or wallet action.
async function checkInstallation(native) {
  app.dock?.hide();
  const expected = require('./package.json');
  const ready = Promise.withResolvers();
  const deadline = setTimeout(() => ready.resolve(false), 15_000);
  const win = await createWindow({
    close: native.close,
    async run(op, args) {
      if (op !== 'configuration') throw new Error();
      const config = await native.run(op, args);
      ready.resolve(config.origin === expected.origin && config.network === expected.network && !config.guestCheckout);
      return config;
    },
  }, false);
  const valid = await ready.promise;
  clearTimeout(deadline);
  if (!valid || win.isDestroyed()) throw new Error();
  win.destroy();
  app.quit();
}
