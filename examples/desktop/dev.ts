import { readFile } from 'node:fs/promises';
import { startHost } from './server.js';

const { GHOSTLINK_TLS_CERT, GHOSTLINK_TLS_KEY } = process.env;
if (!GHOSTLINK_TLS_CERT || !GHOSTLINK_TLS_KEY) {
  throw new Error('Provide a locally trusted localhost certificate and key. See examples/desktop/README.md.');
}
const host = await startHost({ cert: await readFile(GHOSTLINK_TLS_CERT), key: await readFile(GHOSTLINK_TLS_KEY) });
console.log('Testnet 10 login service running at ' + host.origin + '. Start sign-in from the desktop app.');
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => void host.close());
