'use strict';
const { app } = require('electron');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const { fixture } = require('./fixture.cjs');
const { createWindow, entry } = require('../window.cjs');
const { bindDesktop } = require('../../../packages/ghostlink-desktop/electron/host.cjs');

delete process.env.GHOSTLINK_GUEST_TOKEN;
const profile = app.commandLine.getSwitchValue('user-data-dir');
assert.ok(profile.includes('ghostlink-electron-profile-'), 'Run npm run smoke to create a temporary user profile.');
app.setPath('userData', profile);
app.setPath('sessionData', profile);
app.dock?.hide();
app.on('window-all-closed', () => {});

async function smoke() {
  const f = await fixture();
  try {
    const win = await createWindow(options => bindDesktop({ ...options, enableAccountCheck: true }, f.native), false);
    const contents = win.webContents;
    const evaluate = expression => contents.executeJavaScript(expression);
    async function wait(condition) {
      for (let n = 0; n < 100; n++) {
        if (await evaluate(condition)) return;
        await delay(50);
      }
      throw new Error('UI did not reach ' + condition);
    }
    const click = id => evaluate('document.getElementById("' + id + '").click()');
    const ready = id => wait('!document.getElementById("' + id + '").hidden');

    assert.equal(contents.getURL(), entry);
    assert.equal(contents.mainFrame.origin, 'ghostlink-app://desktop');
    const prefs = contents.getLastWebPreferences();
    assert.ok(prefs.contextIsolation && prefs.sandbox && !prefs.nodeIntegration && !prefs.webviewTag);
    assert.equal(await evaluate("typeof require === 'undefined' && typeof process === 'undefined'"), true);
    assert.equal(await evaluate("typeof ghostlinkDesktop.invoke === 'undefined' && !window.__TAURI__"), true);
    assert.equal(await evaluate("window.open('about:blank') === null"), true);
    assert.equal(await evaluate("fetch('ghostlink-app://desktop/index.html').then(() => false, () => true)"), true);
    await ready('guest');
    assert.deepEqual(await evaluate('ghostlinkDesktop.capabilities()'),
      { protocolVersion: 1, accountPayments: true, guestPayments: true });
    assert.equal(await evaluate('ghostlinkDesktop.copyLink().catch(error => error)'), 'LOGIN_LINK_UNAVAILABLE');
    await click('guest');
    await evaluate("document.getElementById('order').value = 'guest-1'");
    await click('review');
    await ready('copy-payment');
    await click('copy-payment');
    await wait("document.getElementById('notice').textContent.includes('copied')");
    f.denyOrders();
    await click('lookup');
    await wait("document.getElementById('title').textContent === 'Payment denied'");
    await click('back');
    await ready('login');
    await click('login');
    await ready('copy');
    await click('copy');
    await wait("document.getElementById('notice').textContent.includes('copied')");
    await click('cancel');
    await ready('login');
    // Replacing the document must release its pending login, even when the
    // replacement has the same URL and reuses the existing main frame.
    await click('login');
    await ready('copy');
    const loaded = once(contents, 'did-finish-load');
    contents.reload();
    await loaded;
    await ready('login');
    assert.equal(await evaluate('ghostlinkDesktop.copyLink().catch(error => error)'), 'LOGIN_LINK_UNAVAILABLE');
    await click('login');
    await ready('copy');
    await f.approve();
    await ready('check');
    await click('check');
    await wait("document.getElementById('notice').textContent.includes('verified')");
    await click('logout');
    await ready('login');
    await evaluate("location.assign('ghostlink-app://desktop/other.html')");
    await delay(100);
    assert.equal(contents.getURL(), entry);
    // A closed window must also retire an unfinished login and its private link.
    await click('login');
    await ready('copy');
    win.destroy();
    await assert.rejects(f.native.run('session', []), error => error === 'UNAVAILABLE');
  } finally { f.close(); }
}

app.whenReady().then(smoke).then(() => {
  console.log('Electron renderer, isolation, guest checkout, login, API and logout passed.');
  app.quit();
}, error => {
  console.error(error);
  app.exit(1);
});
