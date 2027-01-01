'use strict';
// This entry point is for trusted main-process code. Keep the helper transport private.
const { bindDesktop, helperName, resolveHelper, startNative } = require('./host.cjs');

function bindElectronHost({ ipcMain, webContents, documentUrl, resourcesPath, helperSha256, guestToken, enableAccountCheck }) {
  if (process.type !== 'browser') throw new Error('Ghostlink requires the Electron main process.');
  const helper = resolveHelper(resourcesPath, helperSha256);
  const native = startNative(helper, guestToken);
  return bindDesktop({ ipcMain, webContents, documentUrl, enableAccountCheck }, native);
}

module.exports = { bindElectronHost, helperName };
