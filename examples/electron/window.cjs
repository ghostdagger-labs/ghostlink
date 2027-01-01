'use strict';
const { app, BrowserWindow, ipcMain, protocol, session } = require('electron');
const { readFileSync, readdirSync } = require('node:fs');
const { join } = require('node:path');
const { preload } = require('./bridge.cjs');

const scheme = 'ghostlink-app';
const base = scheme + '://desktop/';
const entry = base + 'index.html';
const policy = [
  "default-src 'none'", "script-src 'self'", "style-src 'self'", "img-src 'self'",
  "object-src 'none'", "frame-ancestors 'none'", "base-uri 'none'", "form-action 'none'",
].join('; ');

app.enableSandbox();
protocol.registerSchemesAsPrivileged([{ scheme, privileges: { standard: true, secure: true } }]);

function localSession() {
  const root = join(__dirname, app.isPackaged ? 'ui' : '../desktop/dist');
  const files = new Map();
  function add(name, type) {
    files.set(base + name, { body: readFileSync(join(root, name)), type });
  }
  add('index.html', 'text/html');
  // Build a fixed URL map from trusted bundled assets. Request paths never reach fs.
  for (const file of readdirSync(join(root, 'assets'), { withFileTypes: true })) {
    if (!file.isFile() || !/^index-[A-Za-z0-9_-]+\.(js|css)$/.test(file.name)) continue;
    add('assets/' + file.name, file.name.endsWith('.js') ? 'text/javascript' : 'text/css');
  }
  const ses = session.fromPartition('ghostlink-desktop', { cache: false });
  ses.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  ses.setPermissionCheckHandler(() => false);
  ses.on('will-download', event => event.preventDefault());
  ses.webRequest.onBeforeRequest(({ url, method }, done) => done({ cancel: method !== 'GET' || !files.has(url) }));
  ses.protocol.handle(scheme, request => {
    const file = files.get(request.url);
    if (!file || request.method !== 'GET') return new Response(null, { status: 404 });
    return new Response(file.body, { headers: {
      'Content-Type': file.type, 'Content-Security-Policy': policy,
      'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Cache-Control': 'no-store',
    } });
  });
  return ses;
}

async function createWindow(connect, show = true) {
  const win = new BrowserWindow({
    width: 540, height: 780, minWidth: 370, minHeight: 540, show: false,
    backgroundColor: '#0c0d11', autoHideMenuBar: true,
    webPreferences: {
      session: localSession(), preload, additionalArguments: ['--ghostlink-account-check'],
      contextIsolation: true, sandbox: true, nodeIntegration: false, nodeIntegrationInSubFrames: false,
      webSecurity: true, devTools: false, webviewTag: false, navigateOnDragDrop: false, disableDialogs: true,
    },
  });
  const contents = win.webContents;
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  for (const event of ['will-navigate', 'will-frame-navigate', 'will-redirect', 'will-attach-webview']) {
    contents.on(event, attempt => attempt.preventDefault());
  }
  contents.on('did-navigate-in-page', (_event, url) => { if (url !== entry) win.destroy(); });
  contents.on('render-process-gone', () => win.destroy());
  try {
    const dispose = connect({ ipcMain, webContents: contents, documentUrl: entry });
    win.once('closed', dispose);
    await win.loadURL(entry);
    if (show) win.show();
    return win;
  } catch (error) {
    if (!win.isDestroyed()) win.destroy();
    throw error;
  }
}

module.exports = { createWindow, entry };
