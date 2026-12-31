import { readFile } from 'node:fs/promises';
import { startHost } from './server.js';
import { parseKasAmount } from '../../packages/ghostlink-core/dist/index.js';
import { validateKaspaAddress } from '../../packages/ghostlink-server/dist/index.js';

const { GHOSTLINK_TLS_CERT, GHOSTLINK_TLS_KEY } = process.env;
if (!GHOSTLINK_TLS_CERT || !GHOSTLINK_TLS_KEY) {
  throw new Error('Provide a locally trusted localhost certificate and key. See examples/desktop/README.md.');
}
function configuredOrder() {
  const { GHOSTLINK_ORDER_ID: id, GHOSTLINK_ORDER_FROM: from, GHOSTLINK_ORDER_TO: to, GHOSTLINK_ORDER_KAS: amount } = process.env;
  if ([id, from, to, amount].every(value => value === undefined)) return;
  if (!id || !/^[A-Za-z0-9_-]{1,96}$/.test(id) || !from || !to || !amount) {
    throw new Error('Supply the complete Testnet 10 order. See examples/desktop/README.md.');
  }
  const network = 'testnet-10' as const;
  const { accountId } = validateKaspaAddress(from, network);
  const { address: toAddress } = validateKaspaAddress(to, network);
  const amountSompi = parseKasAmount(amount);
  if (!amountSompi || amountSompi > 2_870_000_000_000_000_000n) throw new Error('Invalid Testnet 10 amount.');
  return {
    database: '.data/desktop/orders.sqlite',
    payments: {
      resolveOrder: ({ orderId, session }: { orderId: string; session: { accountId: string } }) =>
        orderId === id && session.accountId === accountId ? { network, toAddress, amountSompi } : null,
    },
  };
}
const checkout = configuredOrder();
const host = await startHost({ cert: await readFile(GHOSTLINK_TLS_CERT), key: await readFile(GHOSTLINK_TLS_KEY) }, 3443, checkout);
console.log('Testnet 10 service running at ' + host.origin + (checkout ? ' with a configured payment order.' : ' with sign-in only.'));
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => void host.close());
