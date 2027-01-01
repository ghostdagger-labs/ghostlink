'use strict';
const { spawn } = require('node:child_process');
const { createHash } = require('node:crypto');
const { lstatSync, readFileSync } = require('node:fs');
const { isAbsolute, join } = require('node:path');

const helperName = 'ghostlink-electron-host' + (process.platform === 'win32' ? '.exe' : '');

// The expected hash travels inside app.asar. Never search PATH or fall back to
// the development binary when the packaged helper is damaged or missing.
function resolveHelper(resources, expected) {
  if (typeof resources !== 'string' || !isAbsolute(resources) ||
      typeof expected !== 'string' || !/^[0-9a-f]{64}$/.test(expected)) throw new Error('Invalid helper configuration.');
  const binary = join(resources, helperName);
  if (!lstatSync(binary, { throwIfNoEntry: false })?.isFile() ||
      createHash('sha256').update(readFileSync(binary)).digest('hex') !== expected) {
    throw new Error('Invalid desktop helper.');
  }
  return binary;
}

const actions = ['configuration', 'capabilities', 'checkApi', 'session', 'login', 'cancel', 'copyLink', 'logout'];
const payments = ['startPayment', 'paymentStatus', 'copyPaymentLink',
  'startGuestPayment', 'guestPaymentStatus', 'copyGuestPaymentLink'];
const unavailable = 'UNAVAILABLE';
const busy = 'BUSY';

// The Rust client validates the actual values. This additional projection prevents
// a new private field in a future native reply from silently crossing the bridge.
function pick(value, names) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
  const result = {};
  for (const name of names.split(' ')) {
    const field = value[name];
    if (field !== null && !['string', 'boolean', 'number'].includes(typeof field)) throw new Error();
    result[name] = field;
  }
  return result;
}

function project(op, value) {
  if (op === 'configuration') return pick(value, 'origin network guestCheckout');
  if (op === 'capabilities') {
    const capabilities = pick(value, 'protocolVersion accountPayments guestPayments');
    if (Object.keys(value).length !== 3 || capabilities.protocolVersion !== 1 ||
        typeof capabilities.accountPayments !== 'boolean' || typeof capabilities.guestPayments !== 'boolean') {
      throw new Error();
    }
    return capabilities;
  }
  if (op === 'checkApi' && typeof value === 'string' && /^kaspa:(mainnet|testnet-1[01]):[a-z0-9]{61}$/.test(value)) return value;
  if (op === 'login' || (op === 'session' && value !== null)) {
    return pick(value, 'accountId address network chainId issuedAt expiresAt idleExpiresAt');
  }
  if (op.startsWith('start') || op.endsWith('Status')) {
    const result = op.startsWith('start') ? pick(value, 'opened') : {};
    const receipt = value.payment;
    if (receipt === null && op.endsWith('Status')) return { payment: null };
    const identity = op.includes('Guest') || op.startsWith('guest') ? 'kind' : 'fromAddress accountId';
    const payment = pick(receipt, 'clientId orderId network toAddress amountSompi createdAt expiresAt updatedAt status walletId ' + identity);
    if (!Array.isArray(receipt.transactionIds) || receipt.transactionIds.length > 10_000 ||
        !receipt.transactionIds.every(id => typeof id === 'string' && /^[0-9a-f]{64}$/.test(id))) throw new Error();
    payment.transactionIds = receipt.transactionIds;
    if (Object.hasOwn(receipt, 'verification')) {
      payment.verification = pick(receipt.verification,
        'status transactionId acceptingBlockHash blueScoreDepth requiredBlueScoreDepth checkedAt grantedAt');
    }
    return { ...result, payment };
  }
  if (value !== null) throw new Error();
  return null;
}

// Allow only the fixed protocol codes, even on rejected calls and helper failures.
const errors = new Set([
  busy, unavailable, 'CONFIGURATION', 'RANDOM', 'STORAGE', 'LOOPBACK', 'TRANSPORT', 'INVALID_RESPONSE',
  'REJECTED', 'RATE_LIMITED', 'UNAUTHORIZED', 'FORBIDDEN', 'DENIED', 'CANCELLED', 'EXPIRED',
  'ALREADY_SIGNED_IN', 'REVOCATION_PENDING', 'INVALID_ORDER', 'INVALID_PAYMENT', 'CLIPBOARD_UNAVAILABLE',
  'LOGIN_LINK_UNAVAILABLE', 'PAYMENT_LINK_UNAVAILABLE', 'GUEST_UNAVAILABLE',
]);

// Called by the trusted main process only. Never use renderer input to select a
// binary, supply environment variables, choose a URL, or construct command lines.
const helperKeys = new Set([
  'HOME', 'USER', 'LOGNAME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'SYSTEMROOT', 'WINDIR', 'COMSPEC',
  'PATH', 'TMP', 'TEMP', 'TMPDIR', 'LANG', 'LC_ALL', 'DISPLAY', 'WAYLAND_DISPLAY', 'XAUTHORITY',
  'DBUS_SESSION_BUS_ADDRESS', 'XDG_RUNTIME_DIR', 'XDG_CURRENT_DESKTOP', 'XDG_SESSION_TYPE', 'XDG_SESSION_DESKTOP',
  'XDG_CONFIG_HOME', 'XDG_CONFIG_DIRS', 'XDG_DATA_HOME', 'XDG_DATA_DIRS', 'XDG_STATE_HOME', 'XDG_CACHE_HOME',
]);

function helperEnvironment(env) {
  // The helper may open the default browser. Do not pass it the app's secrets,
  // development trust overrides, Node options or loader control variables.
  const childEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (helperKeys.has(key.toUpperCase())) childEnv[key] = value;
  }
  return childEnv;
}

function startNative(executable, guestToken, env = helperEnvironment(process.env)) {
  if (guestToken !== undefined && (typeof guestToken !== 'string' || !/^[0-9a-f]{64}$/.test(guestToken))) {
    throw new Error('Invalid guest configuration.');
  }
  const childEnv = { ...env };
  delete childEnv.GHOSTLINK_GUEST_TOKEN;
  const child = spawn(executable, [], { env: childEnv, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
  const pending = new Map();
  let nextId = 0;
  let buffer = '';
  let closed = false;
  function close() {
    if (closed) return;
    closed = true;
    child.stdin.end(); // EOF cancels any pending login, including the revocation path.
    for (const { reject, timer } of pending.values()) {
      clearTimeout(timer);
      reject(unavailable);
    }
    pending.clear();
    const stop = setTimeout(() => child.kill(), 45_000);
    stop.unref();
    child.once('close', () => clearTimeout(stop));
  }
  for (const stream of [child, child.stdin, child.stdout]) stream.on('error', close);
  child.once('exit', close);
  child.stdin.write(JSON.stringify({ guestToken: guestToken ?? null }) + '\n');
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', data => {
    if (closed) return;
    buffer += data;
    try {
      let end;
      while ((end = buffer.indexOf('\n')) !== -1) {
        if (end > 768 * 1024) throw new Error();
        const reply = JSON.parse(buffer.slice(0, end));
        buffer = buffer.slice(end + 1);
        const request = pending.get(reply.id);
        if (!request) throw new Error();
        if ('waiting' in reply) {
          if (request.op !== 'login' || request.waiting) throw new Error();
          request.waiting = true;
          request.notify(pick(reply.waiting, 'opened expiresAt'));
          continue;
        }
        if ('error' in reply) request.reject(errors.has(reply.error) ? reply.error : unavailable);
        else request.resolve(project(request.op, reply.value));
        pending.delete(reply.id);
        clearTimeout(request.timer);
      }
      if (buffer.length > 768 * 1024) throw new Error();
    } catch { close(); }
  });

  function run(op, args, notify) {
    if (closed) return Promise.reject(unavailable);
    if (actions.includes(op) ? args.length !== 0 : !payments.includes(op) || args.length !== 1 ||
        typeof args[0] !== 'string' || !/^[A-Za-z0-9_-]{1,96}$/.test(args[0])) return Promise.reject(unavailable);
    // One request at a time. Copy and cancellation may interrupt a pending login.
    if (pending.size && !((op === 'copyLink' || op === 'cancel') &&
        [...pending.values()].some(p => p.waiting) && ![...pending.values()].some(p => p.op === op))) {
      return Promise.reject(busy);
    }
    return new Promise((resolve, reject) => {
      const id = ++nextId;
      const timer = setTimeout(close, op === 'login' ? 370_000 : 45_000);
      pending.set(id, { op, resolve, reject, notify, timer });
      child.stdin.write(JSON.stringify({ id, op, orderId: args[0] }) + '\n');
    });
  }
  return { run, close };
}

// Chromium assigns an origin to an app scheme registered as standard + secure.
// Node's URL.origin is "null" for custom schemes, so construct the expected value.
function localOrigin(documentUrl) {
  const url = new URL(documentUrl);
  if (/^(https?|wss?|file|ftp|data|blob|about|javascript|chrome(-extension)?|devtools):$/.test(url.protocol) ||
      !url.hostname || !url.pathname.startsWith('/') || url.href !== documentUrl ||
      url.username || url.password || url.port || /[?#]/.test(documentUrl)) {
    throw new Error('Expected an exact local custom-protocol document URL.');
  }
  return url.protocol + '//' + url.hostname;
}

// Restrict every call and progress event to this exact top-level app document.
function bindDesktop({ ipcMain, webContents: contents, documentUrl, enableAccountCheck }, native) {
  const channels = [];
  let disposed = false;
  function dispose() {
    if (disposed) return;
    disposed = true;
    native.close();
    contents.removeListener('destroyed', dispose);
    contents.removeListener('render-process-gone', dispose);
    for (const channel of channels) ipcMain.removeHandler(channel);
  }
  try {
    const origin = localOrigin(documentUrl);
    if (contents.isDestroyed()) throw new Error('Desktop window is unavailable.');
    contents.once('destroyed', dispose);
    contents.once('render-process-gone', dispose);
    for (const op of [...actions, ...payments]) {
      if (op === 'checkApi' && enableAccountCheck !== true) continue;
      const channel = 'ghostlink:' + op;
      ipcMain.handle(channel, async (event, ...args) => {
        let retired = false;
        let waiting = false;
        let frame;
        // A reload can keep the same URL and WebFrameMain. Never deliver an old
        // request to the new document, even when both are local and trusted.
        const retire = () => {
          retired = true;
          if (!disposed && waiting) {
            waiting = false;
            void native.run('cancel', []).catch(() => {});
          }
        };
        const trusted = () => {
          try {
            return !disposed && !retired && event.sender === contents && !contents.isDestroyed() &&
              frame && frame === contents.mainFrame && frame.origin === origin &&
              frame.url === documentUrl && contents.getURL() === documentUrl;
          } catch { return false; } // A frame can detach while native work settles.
        };
        try {
          frame = event.senderFrame;
          if (!trusted()) return { error: unavailable };
          contents.once('did-navigate', retire);
          const value = await native.run(op, args, progress => {
            waiting = true;
            if (!trusted()) return retire();
            frame.send('ghostlink:waiting', progress);
          });
          return trusted() ? { value } : { error: unavailable };
        } catch (error) {
          return { error: trusted() && errors.has(error) ? error : unavailable };
        } finally {
          contents.removeListener('did-navigate', retire);
        }
      });
      // Never remove another instance's handler when registration fails.
      channels.push(channel);
    }
    return dispose;
  } catch (error) {
    dispose();
    throw error;
  }
}
module.exports = { startNative, bindDesktop, resolveHelper, helperName, helperEnvironment };
