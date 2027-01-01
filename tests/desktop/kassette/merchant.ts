// Runs beside the installed npm packages in the disposable consumer export.
// The browser assets are the SDK's real hosted approval page.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:https';
import { extname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { build } from 'vite';
import { optionsSchema, priceTracks, type Order, type Track } from '@kassette/domain';
import { createDesktopGuestCredential, createGhostlinkServer, createNodeHandler, createSqliteStorage,
  type KaspaPaymentSnapshot } from '@ghostdagger/ghostlink-server';

const clientId = 'kassette-pilot', network = 'testnet-10';
const mime = new Map(Object.entries({
  '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript',
  '.png': 'image/png', '.woff2': 'font/woff2', '.svg': 'image/svg+xml',
}));

function invoice(recipient: string): Order {
  const track = (id: string, owned = false): Track => ({
    id: id.repeat(22), owned, title: 'Fixture', artist: 'Test', album: 'Test',
    duration: 60, source: 'https://example.invalid/' + id, score: 1, match: 'exact',
  });
  const tracks = [track('a'), track('a'), track('b'), track('c', true)];
  const amount = priceTracks(tracks).toString();
  assert.equal(amount, '200000000');
  return { id: randomUUID(), network, recipient, tracks, amount, payment_method: 'manual',
    tx_id: null, fee: null, error: null, status: 'unpaid', options: optionsSchema.parse({}) };
}

export async function merchant(tls: { key: Buffer; cert: Buffer }, owner: string, addresses: [string, string]) {
  const output = await build({ configFile: false, root: join(import.meta.dirname, 'browser'),
    logLevel: 'error', build: { write: false, assetsInlineLimit: 0 } });
  if (!('output' in output)) throw Error('Expected an approval page');
  const files = new Map(output.output.map(file => [file.fileName === 'index.html' ? '/desktop' : '/' + file.fileName, file]));
  const account = invoice(addresses[0]), guest = invoice(addresses[1]);
  const credential = createDesktopGuestCredential();
  const tokenExpiresAt = Date.now() + 300_000;
  const terms = (order: Order) => ({ network, amountSompi: BigInt(order.amount), toAddress: order.recipient } as const);
  const history = new Map<string, KaspaPaymentSnapshot>();
  const server = createServer(tls);
  await new Promise<void>((ok, fail) => {
    server.once('error', fail);
    server.listen(0, '127.0.0.1', ok);
  });
  const origin = 'https://localhost:' + (server.address() as { port: number }).port;
  const storage = createSqliteStorage(join(import.meta.dirname, 'service.sqlite'));
  const db = new DatabaseSync(join(import.meta.dirname, 'delivery.sqlite'));
  db.exec('CREATE TABLE deliveries (id TEXT PRIMARY KEY, grant_key TEXT UNIQUE NOT NULL, resource TEXT NOT NULL)');
  const auth = createGhostlinkServer({
    origin, loginUri: origin + '/desktop', networks: [network], storage,
    desktop: { clients: [{ clientId, name: 'Kassette Pilot' }], payments: {
      resolveOrder: input => input.orderId === account.id && input.session.accountId === owner ? terms(account) : null,
      resolveGuestOrder: input => input.orderId === guest.id && input.network === network
        ? { ...terms(guest), tokenHash: credential.tokenHash, tokenExpiresAt } : null,
      verification: {
        requiredBlueScoreDepth: 10,
        source: { async inspect({ address }) {
          assert(addresses.includes(address));
          return history.get(address) ?? { network, blueScore: 100, transactions: [] };
        } },
      },
    } },
  });
  const handler = createNodeHandler(auth);
  server.on('request', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; font-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'");
    try {
      if (req.headers.host !== new URL(origin).host) return res.writeHead(400).end();
      const path = req.url ?? '';
      if (path.startsWith(auth.prefix + '/')) return await handler(req, res);
      if (req.method !== 'GET') return res.writeHead(405).end();
      const order = [account, guest].find(item => path === '/delivery/' + item.id);
      if (order) {
        const headers = new Headers();
        for (const [name, values] of Object.entries(req.headersDistinct)) {
          for (const value of values ?? []) headers.append(name, value);
        }
        const request = new Request(origin + path, { headers });
        const grant = order === guest
          ? await auth.getDesktopGuestPaymentEntitlement(request, clientId, guest.id, network)
          : await auth.getDesktopPaymentEntitlement(request, clientId, account.id);
        if (!grant || grant.orderId !== order.id || grant.amountSompi !== order.amount ||
            grant.toAddress !== order.recipient || grant.network !== network ||
            (order === account && (!('accountId' in grant) || grant.accountId !== owner))) {
          return res.writeHead(403).end();
        }
        // A row IS the fixture delivery. Never derive permission from the row.
        const resource = JSON.stringify([...new Set(order.tracks.filter(t => !t.owned).map(t => t.id))]);
        db.prepare('INSERT INTO deliveries VALUES (?, ?, ?) ON CONFLICT(grant_key) DO NOTHING')
          .run(order.id, grant.idempotencyKey, resource);
        assert(db.prepare('SELECT 1 FROM deliveries WHERE id=? AND grant_key=? AND resource=?')
          .get(order.id, grant.idempotencyKey, resource));
        return res.writeHead(200, { 'Content-Type': 'application/json' })
          .end(JSON.stringify({ orderId: order.id, delivered: true }));
      }
      const file = files.get(path);
      const type = file && mime.get(extname(file.fileName));
      if (!file || !type) return res.writeHead(404).end();
      res.writeHead(200, { 'Content-Type': type }).end(file.type === 'asset' ? file.source : file.code);
    } catch {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    }
  });
  return {
    origin, account, guest, guestToken: credential.token,
    async observe(order: Order, depth: number | null, at: number) {
      const blueScore = 110 + (depth ?? 10);
      history.set(order.recipient, { network, blueScore, transactions: depth === null ? [] : [{
        transactionId: (order === guest ? 'd' : 'c').repeat(64), accepted: true,
        acceptingBlockHash: 'e'.repeat(64), acceptingBlockBlueScore: 110, acceptingBlockTime: at,
        outputs: [{ address: order.recipient, amountSompi: BigInt(order.amount) }],
      }] });
      return auth.paymentVerification!.reconcile(clientId, order.id);
    },
    delivered: () => db.prepare('SELECT count(*) AS total FROM deliveries').get()?.total,
    async close() {
      server.closeAllConnections();
      await new Promise<void>(ok => server.close(() => ok()));
      storage.close?.();
      db.close();
    },
  };
}
