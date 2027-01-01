'use strict';
// This loopback-only HTTPS peer exercises the real Rust client. No extension,
// clipboard, personal keyring, browser launch or live transaction is involved.
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { createServer } = require('node:https');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { helperEnvironment, startNative } = require('../../../packages/ghostlink-desktop/electron/host.cjs');

const address = 'kaspatest:qpumuen7l8wthtz45p3ftn58pvrs9xlumvkuu2xet8egzkcklqtes5z8rkmpd';
const accountId = 'kaspa:testnet-10:' + address.split(':')[1];
const access = 'a'.repeat(64), guest = 'b'.repeat(64), handle = 'c'.repeat(64), code = 'd'.repeat(64);
const executable = join(__dirname, '../native/target/debug/examples/fixture' + (process.platform === 'win32' ? '.exe' : ''));

async function fixture(guestEnabled = true) {
  const directory = mkdtempSync(join(tmpdir(), 'ghostlink-electron-tls-'));
  const cert = join(directory, 'cert.pem');
  writeFileSync(join(directory, 'tls.cnf'), [
    '[req]', 'distinguished_name=dn', 'prompt=no', 'x509_extensions=ext', '[dn]', 'CN=localhost',
    '[ext]', 'subjectAltName=IP:127.0.0.1', 'basicConstraints=critical,CA:FALSE', 'extendedKeyUsage=serverAuth',
  ].join('\n') + '\n');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-config', 'tls.cnf',
    '-keyout', 'key.pem', '-out', 'cert.pem'], { cwd: directory, stdio: 'ignore' });
  const now = Date.now();
  const issuedAt = new Date(now).toISOString(), expiresAt = new Date(now + 240_000).toISOString();
  const network = 'testnet-10';
  const session = { accountId, address, network, chainId: 'kaspa:testnet-10', issuedAt, expiresAt, idleExpiresAt: expiresAt };
  const orders = new Map();
  let login;
  let active = false;
  let origin;
  const server = createServer({ key: readFileSync(join(directory, 'key.pem')), cert: readFileSync(cert) }, async (req, res) => {
    const path = req.url.replace(/^\/auth\/ghostlink\/desktop\//, '');
    const send = (value, status = 200) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(value));
    };
    let text = '';
    for await (const data of req) text += data;
    const body = JSON.parse(text || '{}');
    if (path === 'start') {
      login = body;
      return send({ authorizationUrl: origin + '/desktop#request=' + handle, expiresAt });
    }
    if (path === 'token') {
      if (body.code !== code || body.redirectUri !== login.redirectUri || login.codeChallengeMethod !== 'S256' ||
          createHash('sha256').update(body.codeVerifier).digest('base64url') !== login.codeChallenge) return send({}, 403);
      active = true;
      return send({ accessToken: access, session });
    }
    const isGuest = path.startsWith('guest-payments/');
    if (isGuest ? (req.headers.authorization !== 'Ghostlink-Guest ' + guest || body.network !== network) :
      (!active || req.headers.authorization !== 'Bearer ' + access)) return send({}, 401);
    if (path === 'session') return send({ session });
    if (path === 'logout') { active = false; return send({ ok: true }); }
    if (path === '/api/private') return send({ accountId });
    const key = isGuest + '-' + body.orderId;
    if (path.endsWith('/start') && !orders.has(key)) {
      const payment = {
        clientId: 'ghostlink-desktop', orderId: body.orderId, network, toAddress: address, amountSompi: '12500000',
        createdAt: issuedAt, updatedAt: issuedAt, expiresAt, status: 'pending', walletId: null, transactionIds: [],
        ...(isGuest ? { kind: 'guest' } : { accountId, fromAddress: address }),
      };
      orders.set(key, payment);
      return send({ payment, authorizationUrl: origin + '/desktop#' + (isGuest ? 'guest' : 'payment') + '=' + handle });
    }
    return send({ payment: orders.get(key) ?? null });
  });
  await new Promise((resolve, reject) => server.on('error', reject).listen(0, '127.0.0.1', resolve));
  origin = 'https://127.0.0.1:' + server.address().port;
  const native = startNative(executable, guestEnabled ? guest : undefined,
    { ...helperEnvironment(process.env), TEST_ORIGIN: origin, TEST_CA: cert });
  return {
    origin, native, accountId,
    async approve() {
      const callback = new URL(login.redirectUri);
      if (callback.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(callback.hostname)) throw new Error('Unexpected callback');
      const result = await fetch(login.redirectUri + '?code=' + code + '&state=' + login.state, { redirect: 'error' });
      await result.text();
    },
    denyOrders() { for (const order of orders.values()) order.status = 'denied'; },
    close() {
      native.close();
      server.close();
      server.closeAllConnections();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}
module.exports = { fixture, secrets: [handle, access, guest, code] };
