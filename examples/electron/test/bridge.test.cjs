'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { bindDesktop } = require('../bridge.cjs');
const { fixture, secrets } = require('./fixture.cjs');

test('only the registered top frame may call fixed host methods', async () => {
  const handlers = new Map();
  const url = 'ghostlink-app://desktop/index.html';
  const frame = { url };
  const contents = { mainFrame: frame, getURL: () => url, isDestroyed: () => false };
  const event = { sender: contents, senderFrame: frame };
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
  const dispose = bindDesktop({
    handle: (name, fn) => handlers.set(name, fn), removeHandler: name => handlers.delete(name),
  }, contents, url, native);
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
  assert.equal(calls, 0);
  assert.deepEqual(await handlers.get('ghostlink:session')(event), { value: 1 });
  assert.deepEqual(await handlers.get('ghostlink:capabilities')(event), { error: 'UNAVAILABLE' });
  assert.deepEqual(await handlers.get('ghostlink:login')(event), { error: 'CANCELLED' });
  dispose();
  assert.equal(handlers.size, 0);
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
  const { helperName, resolveHelper } = require('../bridge.cjs');
  const root = mkdtempSync(join(tmpdir(), 'ghostlink-resources-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const expected = createHash('sha256').update('original').digest('hex');
  const binary = join(root, helperName);
  assert.throws(() => resolveHelper(root, expected));
  writeFileSync(binary, 'original');
  assert.throws(() => resolveHelper(root));
  assert.equal(resolveHelper(root, expected), binary);
  writeFileSync(binary, 'changed');
  assert.throws(() => resolveHelper(root, expected));
});

test('child process inherits only required desktop environment variables', () => {
  const { helperEnvironment } = require('../bridge.cjs');
  const desktop = { Path: 'system', HOME: 'home', DISPLAY: ':0', XDG_RUNTIME_DIR: 'session', SystemRoot: 'os' };
  assert.deepEqual(helperEnvironment({
    ...desktop, GHOSTLINK_GUEST_TOKEN: 'private', GHOSTLINK_DEV_CA: 'local', DATABASE_URL: 'private',
    NODE_OPTIONS: 'ignored', LD_PRELOAD: 'ignored', TEST_CA: 'ignored', DYLD_INSERT_LIBRARIES: 'ignored',
  }), desktop);
});
