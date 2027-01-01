'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { bindDesktop, helperEnvironment, helperName, resolveHelper } = require('../../../packages/ghostlink-desktop/electron/host.cjs');
const { fixture, secrets } = require('./fixture.cjs');

test('standalone preload only exposes the fixed bridge in a sandboxed, isolated main frame', async () => {
  const { readFileSync } = require('node:fs');
  const { runInNewContext } = require('node:vm');
  const source = readFileSync(require.resolve('../../../packages/ghostlink-desktop/electron/preload.cjs'), 'utf8');
  const ipcRenderer = new EventEmitter();
  ipcRenderer.invoke = async () => { throw new Error('private IPC diagnostic'); };
  function load(settings) {
    let api;
    runInNewContext(source, {
      process: { isMainFrame: true, sandboxed: true, contextIsolated: true, argv: [], ...settings },
      require(name) {
        assert.equal(name, 'electron');
        return { ipcRenderer, contextBridge: { exposeInMainWorld(key, value) {
          assert.equal(key, 'ghostlinkDesktop');
          api = value;
        } } };
      },
    });
    return api;
  }
  for (const key of ['isMainFrame', 'sandboxed', 'contextIsolated']) assert.equal(load({ [key]: false }), undefined);
  const api = load({});
  assert.deepEqual(Object.keys(api).sort(), [
    'cancel', 'capabilities', 'configuration', 'copyGuestPaymentLink', 'copyLink', 'copyPaymentLink',
    'guestPaymentStatus', 'login', 'logout', 'paymentStatus', 'session', 'startGuestPayment', 'startPayment',
  ]);
  await assert.rejects(api.login(), error => error === 'UNAVAILABLE');
  assert.equal(ipcRenderer.listenerCount('ghostlink:waiting'), 0);
});

function windowFixture() {
  const handlers = new Map();
  const url = 'ghostlink-app://desktop/index.html';
  const frame = { url, origin: 'ghostlink-app://desktop' };
  const contents = Object.assign(new EventEmitter(), { mainFrame: frame, getURL: () => url, isDestroyed: () => false });
  const event = { sender: contents, senderFrame: frame };
  const ipcMain = {
    handle(name, fn) {
      if (handlers.has(name)) throw new Error('Channel already registered.');
      handlers.set(name, fn);
    },
    removeHandler: name => handlers.delete(name),
  };
  const options = { ipcMain, webContents: contents, documentUrl: url };
  return { handlers, url, frame, event, contents, options };
}

test('only the registered top frame may call fixed host methods', async () => {
  const { handlers, url, frame, event, options } = windowFixture();
  let calls = 0;
  const native = {
    run(op) {
      calls++;
      if (op === 'capabilities') throw 'BUSY #private';
      if (op === 'login') throw 'CANCELLED';
      return calls;
    },
    close() {},
  };
  const dispose = bindDesktop({ ...options, enableAccountCheck: true }, native);
  assert.equal(handlers.size, 14);
  assert.equal(handlers.has('ghostlink:invoke'), false);
  for (const invalid of [{}, { ...event, sender: {} }, { ...event, senderFrame: { url } }]) {
    for (const handle of handlers.values()) assert.deepEqual(await handle(invalid), { error: 'UNAVAILABLE' });
  }
  for (const suffix of ['?next=evil', '#x', '/other']) {
    frame.url = url + suffix;
    for (const handle of handlers.values()) assert.deepEqual(await handle(event), { error: 'UNAVAILABLE' });
  }
  frame.url = url;
  frame.origin = 'null';
  assert.deepEqual(await handlers.get('ghostlink:session')(event), { error: 'UNAVAILABLE' });
  frame.origin = 'ghostlink-app://desktop';
  assert.equal(calls, 0);
  assert.deepEqual(await handlers.get('ghostlink:session')(event), { value: 1 });
  assert.deepEqual(await handlers.get('ghostlink:capabilities')(event), { error: 'UNAVAILABLE' });
  assert.deepEqual(await handlers.get('ghostlink:login')(event), { error: 'CANCELLED' });
  dispose();
  assert.equal(handlers.size, 0);
});

test('default host omits the account probe and removes owned handlers on crash, destruction or explicit cleanup', async () => {
  for (const reason of ['destroyed', 'render-process-gone', 'dispose']) {
    const { handlers, contents, options, event } = windowFixture();
    const pending = Promise.withResolvers();
    let closed = 0;
    const dispose = bindDesktop(options, { run: () => pending.promise, close() { closed++; } });
    assert.equal(handlers.size, 13);
    assert.equal(handlers.has('ghostlink:checkApi'), false);
    const flight = handlers.get('ghostlink:session')(event);
    if (reason === 'dispose') dispose();
    else contents.emit(reason);
    dispose();
    pending.resolve('private');
    assert.deepEqual(await flight, { error: 'UNAVAILABLE' });
    assert.equal(closed, 1);
    assert.equal(handlers.size, 0);
    assert.equal(contents.listenerCount('destroyed') + contents.listenerCount('render-process-gone'), 0);
  }
});

test('reloading the same document cancels an unfinished login and withholds old progress and results', async () => {
  for (const reloadBeforeProgress of [false, true]) {
    const { handlers, contents, options, event, frame } = windowFixture();
    const pending = Promise.withResolvers();
    const sent = [];
    frame.send = (...args) => sent.push(args);
    let notify;
    const calls = [];
    const dispose = bindDesktop(options, {
      async run(op, args, progress) {
        calls.push(op);
        if (op === 'login') {
          notify = progress;
          return pending.promise;
        }
        return null;
      },
      close() {},
    });
    const flight = handlers.get('ghostlink:login')(event);
    const waiting = { opened: false, expiresAt: new Date().toISOString() };
    if (!reloadBeforeProgress) notify(waiting);
    // Same URL, frame identity and origin, but a new local document.
    contents.emit('did-navigate');
    if (reloadBeforeProgress) notify(waiting);
    assert.deepEqual(sent, reloadBeforeProgress ? [] : [['ghostlink:waiting', waiting]]);
    assert.deepEqual(calls, ['login', 'cancel']);
    pending.resolve('old-identity');
    assert.deepEqual(await flight, { error: 'UNAVAILABLE' });
    assert.deepEqual(await handlers.get('ghostlink:session')(event), { value: null });
    assert.equal(contents.listenerCount('did-navigate'), 0);
    dispose();
  }
});

test('a detached frame receives neither the result nor a specific failure from a previous request', async () => {
  for (const failure of [false, true]) {
    const { handlers, contents, options, event, frame } = windowFixture();
    const pending = Promise.withResolvers();
    const dispose = bindDesktop(options, { run: () => pending.promise, close() {} });
    const flight = handlers.get('ghostlink:session')(event);
    Object.defineProperty(frame, 'url', { get() { throw new Error('Frame detached'); } });
    if (failure) pending.reject('REVOCATION_PENDING');
    else pending.resolve('old identity');
    assert.deepEqual(await flight, { error: 'UNAVAILABLE' });
    assert.equal(contents.listenerCount('did-navigate'), 0);
    dispose();
  }
});

test('rejects nonlocal or ambiguous documents and rolls back partial IPC registration', () => {
  const { handlers, options } = windowFixture();
  let closed = 0;
  const native = { close() { closed++; } };
  for (const documentUrl of ['file:///app/index.html', 'https://app.example/ui', 'http://localhost:3000/app',
    'app://name:secret@local/index.html', 'app://local/a?q', 'app://local/index.html#hash']) {
    assert.throws(() => bindDesktop({ ...options, documentUrl }, native));
  }
  assert.equal(closed, 6);
  assert.equal(handlers.size, 0);
  handlers.set('ghostlink:login', 'existing');
  assert.throws(() => bindDesktop(options, native), /already registered/);
  assert.equal(closed, 7);
  assert.deepEqual([...handlers], [['ghostlink:login', 'existing']]);
});

test('native sidecar handles cancellation, PKCE login, guest and account links without exposing secrets', { timeout: 20000 }, async t => {
  const f = await fixture();
  t.after(f.close);
  const run = async (op, ...args) => {
    const result = await f.native.run(op, args);
    for (const secret of secrets) assert.ok(!JSON.stringify(result).includes(secret));
    return result;
  };
  assert.deepEqual(await run('configuration'), { origin: f.origin, network: 'testnet-10', guestCheckout: true });
  assert.deepEqual(await run('capabilities'), { protocolVersion: 1, accountPayments: true, guestPayments: true });
  assert.equal(await run('session'), null);
  for (const [op, args] of [['invoke', []], ['configuration', ['other']], ['capabilities', [1]], ['startPayment', [{ id: 'bad' }]],
    ['startPayment', ['../bad']], ['startGuestPayment', ['x', 'secret']], ['startPayment', ['x'.repeat(97)]]]) {
    await assert.rejects(run(op, ...args));
  }
  await assert.rejects(run('startPayment', 'example'), error => error === 'UNAUTHORIZED');
  await run('startGuestPayment', 'pending-guest');
  for (const cancel of [true, false]) {
    const { promise, resolve } = Promise.withResolvers();
    const login = f.native.run('login', [], resolve);
    const waiting = await Promise.race([promise, login]);
    assert.deepEqual(Object.keys(waiting).sort(), ['expiresAt', 'opened']);
    assert.equal(waiting.opened, false);
    await assert.rejects(run('session'), error => error === 'BUSY');
    await assert.rejects(run('capabilities'), error => error === 'BUSY');
    assert.equal(await run('copyLink'), null);
    if (cancel) {
      const rejected = assert.rejects(login, error => error === 'CANCELLED');
      await run('cancel');
      await rejected;
    } else {
      await f.approve();
      assert.equal((await login).accountId, f.accountId);
    }
    await assert.rejects(run('copyLink'), error => error === 'LOGIN_LINK_UNAVAILABLE');
  }
  assert.equal(await run('checkApi'), f.accountId);
  assert.equal(await run('copyGuestPaymentLink', 'pending-guest'), null);
  for (const [start, status, copy] of [
    ['startPayment', 'paymentStatus', 'copyPaymentLink'], ['startGuestPayment', 'guestPaymentStatus', 'copyGuestPaymentLink'],
  ]) {
    assert.deepEqual(await run(status, 'example'), { payment: null });
    const receipt = await run(start, 'example');
    assert.equal(receipt.opened, false);
    assert.equal(receipt.payment.status, 'pending');
    if (start === 'startPayment') assert.equal(receipt.payment.accountId, f.accountId);
    else assert.equal(receipt.payment.kind, 'guest');
    assert.deepEqual(await run(start, 'example'), receipt);
    assert.equal(await run(copy, 'example'), null);
    f.denyOrders();
    await assert.rejects(run(copy, 'example'), error => error === 'PAYMENT_LINK_UNAVAILABLE');
    assert.equal((await run(status, 'example')).payment.status, 'denied');
  }
  await run('startGuestPayment', 'before-logout');
  await run('logout');
  assert.equal(await run('copyGuestPaymentLink', 'before-logout'), null);
  assert.equal(await run('session'), null);
});

test('guest operations fail closed without a provisioned secret', async t => {
  const f = await fixture(false);
  t.after(f.close);
  assert.equal((await f.native.run('configuration', [])).guestCheckout, false);
  assert.deepEqual(await f.native.run('capabilities', []), { protocolVersion: 1, accountPayments: true, guestPayments: false });
  await assert.rejects(f.native.run('startGuestPayment', ['example']), error => error === 'GUEST_UNAVAILABLE');
});

test('the installed helper must match the digest in the archive and may not be missing or replaced', t => {
  const { createHash } = require('node:crypto');
  const { mkdtempSync, rmSync, writeFileSync } = require('node:fs');
  const { join } = require('node:path');
  const { tmpdir } = require('node:os');
  const root = mkdtempSync(join(tmpdir(), 'ghostlink-resources-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const expected = createHash('sha256').update('original').digest('hex');
  const binary = join(root, helperName);
  assert.throws(() => resolveHelper(root, expected));
  assert.throws(() => resolveHelper('.', expected));
  writeFileSync(binary, 'original');
  assert.throws(() => resolveHelper(root));
  assert.equal(resolveHelper(root, expected), binary);
  writeFileSync(binary, 'changed');
  assert.throws(() => resolveHelper(root, expected));
});

test('child process inherits only required desktop environment variables', () => {
  const desktop = { Path: 'system', HOME: 'home', DISPLAY: ':0', XDG_RUNTIME_DIR: 'session', SystemRoot: 'os' };
  assert.deepEqual(helperEnvironment({
    ...desktop, GHOSTLINK_GUEST_TOKEN: 'private', GHOSTLINK_DEV_CA: 'local', DATABASE_URL: 'private',
    NODE_OPTIONS: 'ignored', LD_PRELOAD: 'ignored', TEST_CA: 'ignored', DYLD_INSERT_LIBRARIES: 'ignored',
    XDG_PRIVATE_TOKEN: 'ignored', XDG_API_KEY: 'ignored',
  }), desktop);
});
