import { readFile } from 'node:fs/promises';
import { startHost } from './server.js';
import { parseKasAmount } from '../../packages/ghostlink-core/dist/index.js';
import { createKaspaRestSource, validateKaspaAddress } from '../../packages/ghostlink-server/dist/index.js';

const { GHOSTLINK_TLS_CERT, GHOSTLINK_TLS_KEY } = process.env;
if (!GHOSTLINK_TLS_CERT || !GHOSTLINK_TLS_KEY) {
  throw new Error('Provide a locally trusted localhost certificate and key. See examples/desktop/README.md.');
}
function configuredOrder() {
  const { GHOSTLINK_ORDER_ID: id, GHOSTLINK_ORDER_FROM: from, GHOSTLINK_ORDER_TO: to, GHOSTLINK_ORDER_KAS: amount } = process.env;
  const guest = process.env.GHOSTLINK_GUEST_TOKEN_HASH;
  const { GHOSTLINK_KASPA_REST_ORIGIN: origin, GHOSTLINK_REQUIRED_BLUE_SCORE_DEPTH: depth } = process.env;
  if ([id, from, to, amount, origin, depth, guest].every(value => value === undefined)) return;
  if (!id || !/^[A-Za-z0-9_-]{1,96}$/.test(id) || !to || !amount ||
      (guest === undefined ? !from : (from !== undefined || !/^[a-f0-9]{64}$/.test(guest)))) {
    throw new Error('Supply the complete Testnet 10 order. See examples/desktop/README.md.');
  }
  const network = 'testnet-10' as const;
  const verify = origin !== undefined || depth !== undefined;
  if (verify && (!origin || !depth || !/^[1-9][0-9]*$/.test(depth) || !Number.isSafeInteger(Number(depth)))) {
    throw new Error('Supply both a trusted Testnet 10 HTTPS origin and a positive blue score depth.');
  }
  const accountId = from && validateKaspaAddress(from, network).accountId;
  const tokenExpiresAt = Date.now() + 60 * 60_000; // Local demo only. Persist expiry in a merchant service.
  const { address: toAddress } = validateKaspaAddress(to, network);
  const amountSompi = parseKasAmount(amount);
  if (!amountSompi || amountSompi > 2_870_000_000_000_000_000n) throw new Error('Invalid Testnet 10 amount.');
  return {
    database: '.data/desktop/orders.sqlite',
    payments: {
      verification: verify ? {
        source: createKaspaRestSource({ origin: origin!, network }), requiredBlueScoreDepth: Number(depth),
      } : undefined,
      resolveGuestOrder: guest ? ({ orderId }: { orderId: string }) => orderId === id ?
        { network, toAddress, amountSompi, tokenHash: guest, tokenExpiresAt } : null : undefined,
      resolveOrder: guest ? undefined : ({ orderId, session }: { orderId: string; session: { accountId: string } }) =>
        orderId === id && session.accountId === accountId ? { network, toAddress, amountSompi } : null,
    },
  };
}
const checkout = configuredOrder();
const host = await startHost({ cert: await readFile(GHOSTLINK_TLS_CERT), key: await readFile(GHOSTLINK_TLS_KEY) }, 3443, checkout);
console.log('Testnet 10 service running at ' + host.origin + (checkout ? ' with a configured payment order.' : ' with sign-in only.'));
// A server-owned scheduler. Native status reads never trigger network requests.
let stopped = false;
let timer: NodeJS.Timeout | undefined;
let running: Promise<void> | undefined;
async function poll() {
  try { await host.paymentVerification!.reconcileDue(); }
  catch { console.error('Desktop payment verification worker failed.'); }
  if (!stopped) timer = setTimeout(() => { running = poll(); }, 5000);
}
if (host.paymentVerification) {
  console.log('Independent Testnet 10 verification enabled.');
  running = poll();
}
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, async () => {
  if (stopped) return;
  stopped = true;
  clearTimeout(timer);
  await running;
  await host.close();
});
