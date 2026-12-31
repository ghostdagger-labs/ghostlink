import { createServer } from 'node:https';
import { extname, resolve } from 'node:path';
import { build } from 'vite';
import type { Network } from '../../packages/ghostlink-core/dist/index.js';
import { createGhostlinkServer, createNodeHandler, createSqliteStorage } from '../../packages/ghostlink-server/dist/index.js';
import type { DesktopPaymentConfig } from '../../packages/ghostlink-server/dist/index.js';

const clientId = 'ghostlink-desktop';
const mime: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript',
  '.png': 'image/png', '.woff2': 'font/woff2', '.svg': 'image/svg+xml',
};

// Compile only the approval page. Avoid dev-server endpoints or third-party scripts
// on the trusted login origin. A deployed app can serve these as static assets.
async function bundle() {
  const core = resolve(import.meta.dirname, '../../packages/ghostlink-core/dist');
  const result = await build({
    root: resolve(import.meta.dirname, 'browser'), configFile: false, logLevel: 'error',
    resolve: { alias: [
      { find: /^@ghostdagger\/ghostlink-core$/, replacement: resolve(core, 'index.js') },
      { find: '@ghostdagger/ghostlink-core', replacement: core },
    ] },
    build: { write: false, assetsInlineLimit: 0 },
  });
  if (!('output' in result)) throw new Error('Unexpected approval page bundle.');
  const files = new Map<string, { data: string | Uint8Array; type: string }>();
  for (const file of result.output) {
    const type = mime[extname(file.fileName)];
    if (type) files.set(file.fileName === 'index.html' ? '/desktop' : '/' + file.fileName,
      { type, data: file.type === 'asset' ? file.source : file.code });
  }
  return files;
}

/** Local Testnet 10 example of the HTTPS service a desktop app developer would host. */
export async function startHost(tls: { key: Buffer; cert: Buffer }, port = 3443,
  checkout?: { database: string; payments: DesktopPaymentConfig }, network: Network = 'testnet-10') {
  const files = await bundle();
  const server = createServer(tls);
  await new Promise<void>((ok, fail) => {
    server.once('error', fail);
    server.listen(port, '127.0.0.1', ok);
  });
  const origin = 'https://localhost:' + (server.address() as { port: number }).port;
  const storage = createSqliteStorage(checkout?.database ?? ':memory:');
  const auth = createGhostlinkServer({
    origin, loginUri: origin + '/desktop', networks: [network], storage,
    desktop: { clients: [{ clientId, name: 'Ghostlink Desktop' }], payments: checkout?.payments },
  });
  const handle = createNodeHandler(auth);
  server.on('request', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; font-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'");
    try {
      if (req.headers.host !== new URL(origin).host) return res.writeHead(400).end();
      const path = req.url ?? '';
      if (path.startsWith(auth.prefix + '/')) return await handle(req, res);
      if (req.method !== 'GET') return res.writeHead(405).end();
      const order = /^\/api\/(orders|guest-orders)\/([A-Za-z0-9_-]{1,96})\/entitlement$/.exec(path);
      if (path === '/api/private' || order) {
        const headers = new Headers();
        for (const [key, values] of Object.entries(req.headersDistinct)) {
          for (const value of values ?? []) headers.append(key, value);
        }
        const request = new Request(origin + path, { headers });
        if (order) {
          const grant = order[1] === 'guest-orders'
            ? await auth.getDesktopGuestPaymentEntitlement(request, clientId, order[2]!, network)
            : await auth.getDesktopPaymentEntitlement(request, clientId, order[2]!);
          if (!grant) return res.writeHead(403).end();
          return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(grant));
        }
        const session = await auth.getDesktopSession(request, clientId);
        return res.writeHead(session ? 200 : 401, { 'Content-Type': 'application/json' })
          .end(JSON.stringify({ accountId: session?.accountId ?? null }));
      }
      const file = files.get(path);
      if (!file) return res.writeHead(404).end();
      res.writeHead(200, { 'Content-Type': file.type }).end(file.data);
    } catch {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    }
  });
  return {
    origin, paymentVerification: auth.paymentVerification,
    async close() {
      server.closeAllConnections();
      await new Promise<void>(ok => server.close(() => ok()));
      storage.close?.();
    },
  };
}
