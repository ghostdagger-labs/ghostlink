'use strict';
const { app } = require('electron');
const { createRequire } = require('node:module');
const { join } = require('node:path');

// Resolve the private package's actual exports in the checkout and in the ASAR.
const sdk = createRequire(join(__dirname, app.isPackaged
  ? 'sdk/package.json' : '../../packages/ghostlink-desktop/package.json'));
const { bindElectronHost, helperName } = sdk('@ghostdagger/ghostlink-desktop/electron/main');
const preload = sdk.resolve('@ghostdagger/ghostlink-desktop/electron/preload');
module.exports = { bindElectronHost, helperName, preload };
