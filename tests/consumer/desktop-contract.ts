// Typecheck under NodeNext, then run directly on Node 24 in the clean consumer.
import assert from 'node:assert/strict';
import {
  desktopWalletEligibility, discoverKcc12Providers, openDesktopAuthorization, openDesktopGuestPayment,
  openDesktopPayment, parseDesktopGuestPayment, parseDesktopPayment, type DesktopGuestPayment,
} from '@ghostdagger/ghostlink-core';
import * as root from '@ghostdagger/ghostlink-server';
import * as server from '@ghostdagger/ghostlink-server/server';

// No browser context, wallet prompts or HTTP requests.
for (const open of [openDesktopAuthorization, openDesktopPayment, openDesktopGuestPayment]) {
  await assert.rejects(open(), { code: 'INVALID_REQUEST' });
}
assert.deepEqual(discoverKcc12Providers(), []);
assert.equal(desktopWalletEligibility('kasten', 'testnet-10', 'guest-payment', 1n).eligible, true);
assert.equal(desktopWalletEligibility('kasten', 'testnet-11', 'login').eligible, false);
for (const key of ['createDesktopGuestCredential', 'desktopGuestTokenHash', 'createKaspaRestSource'] as const) {
  assert.equal(root[key], server[key]);
}
const network = 'testnet-10';
const rest: root.KaspaPaymentSource = server.createKaspaRestSource({ origin: 'https://indexer.invalid', network });
assert.equal(typeof rest.inspect, 'function');

// Exercise the server-to-core receipt contract without contacting an indexer or sending funds.
const { token, tokenHash } = root.createDesktopGuestCredential();
assert.equal(server.desktopGuestTokenHash(token), tokenHash);
const clientId = 'consumer', orderId = 'order_1', origin = 'https://app.example';
const toAddress = 'kaspatest:qpumuen7l8wthtz45p3ftn58pvrs9xlumvkuu2xet8egzkcklqtes5z8rkmpd';
const storage = root.createSqliteStorage(':memory:');
try {
  const config = { origin, loginUri: origin + '/desktop', storage };
  const desktop: server.DesktopConfig = {
    clients: [{ clientId, name: 'Consumer' }],
    payments: {
      resolveGuestOrder: () => ({ network, toAddress, amountSompi: 1n, tokenHash, tokenExpiresAt: Date.now() + 60_000 }),
      verification: {
        requiredBlueScoreDepth: 3,
        source: { inspect: async () => ({ network, blueScore: 100, transactions: [] }) },
      },
    },
  };
  const request = new Request(origin + '/auth/ghostlink/desktop/guest-payments/start', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Ghostlink-Guest ' + token },
    body: JSON.stringify({ clientId, orderId, network }),
  });
  assert.equal((await root.createGhostlinkServer(config).handle(request.clone())).status, 404);
  const auth = server.createGhostlinkServer({ ...config, desktop });
  const response = await auth.handle(request);
  assert.equal(response.status, 200);
  const receipt: DesktopGuestPayment = parseDesktopGuestPayment((await response.json()).payment);
  assert.equal(receipt.orderId, orderId);
  assert.equal(receipt.amountSompi, '1');
  assert.equal(receipt.verification?.status, 'pending');
  assert.throws(() => parseDesktopPayment(receipt), { code: 'INVALID_REQUEST' });
  assert.equal(await auth.getDesktopSession(request, clientId), null);
  assert.equal(await auth.getDesktopPaymentEntitlement(request, clientId, orderId), null);
  assert.equal(await auth.getDesktopGuestPaymentEntitlement(request, clientId, orderId, network), null);
  assert.deepEqual(await auth.paymentVerification?.reconcileDue(), []);
} finally {
  storage.close?.();
}
console.log('Installed desktop APIs passed SSR, server entry point and in-memory guest order checks.');
