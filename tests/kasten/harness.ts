import { createServer as httpsServer } from 'node:https';
import { request } from 'node:http';
import { createServer as netServer } from 'node:net';
import { createHash, randomUUID, X509Certificate } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createServer as viteServer } from 'vite';
import vue from '@vitejs/plugin-vue';
import react from '@vitejs/plugin-react';
import { Pool } from 'pg';
import { createGhostlinkServer, createNodeHandler, createSqliteStorage, migratePostgresStorage } from '../../packages/ghostlink-server/src/index';
import { startNeonProxy } from '../postgres/neon-proxy';

export const releaseSha256 = '031279b23948aa098b17025ddedaf47c0b46c6022e88ee1d0d0b9ea3e7d72e66';
export async function unpackRelease(expected = { version: '0.2.0', sha256: releaseSha256 }) {
  const file = process.env.KASTEN_RELEASE_ZIP;
  if (!file) throw new Error('Set KASTEN_RELEASE_ZIP to the exact reviewed Kasten ZIP.');
  if (createHash('sha256').update(await readFile(file)).digest('hex') !== expected.sha256) throw new Error('Kasten ZIP differs from the reviewed production artifact.');
  const directory = await mkdtemp(join(tmpdir(), 'ghostlink-kasten-release-'));
  execFileSync('unzip', ['-q', file, '-d', directory]);
  const manifest = JSON.parse(await readFile(join(directory, 'manifest.json'), 'utf8'));
  if (manifest.version !== expected.version || manifest.name !== 'Kasten — Kaspa Wallet') throw new Error('Expected the production extension.');
  return { directory, close: () => rm(directory, { recursive: true, force: true }) };
}
async function unusedPort(): Promise<number> {
  const server = netServer();
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  await new Promise<void>(resolve => server.close(() => resolve()));
  return port;
}

/** Real framework pages and real unchanged verifier/storage behind an isolated HTTPS origin. */
export async function startHarness(framework: 'vue' | 'react' | 'nuxt' | 'next') {
  const root = resolve('.');
  const directory = await mkdtemp(join(tmpdir(), 'ghostlink-kasten-https-'));
  const cleanup: Array<() => Promise<unknown>> = [];
  await writeFile(join(directory, 'openssl.cnf'), '[req]\ndistinguished_name=dn\nx509_extensions=ext\nprompt=no\n[dn]\nCN=localhost\n[ext]\nsubjectAltName=DNS:localhost,IP:127.0.0.1\n');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-config', join(directory, 'openssl.cnf'), '-keyout', join(directory, 'key.pem'), '-out', join(directory, 'cert.pem')], { stdio: 'ignore' });
  const cert = await readFile(join(directory, 'cert.pem'));
  const spki = createHash('sha256').update(new X509Certificate(cert).publicKey.export({ type: 'spki', format: 'der' })).digest('base64');
  let serve: Parameters<typeof httpsServer>[1];
  const server = httpsServer({ key: await readFile(join(directory, 'key.pem')), cert }, (req, res) => serve?.(req, res));
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  // Next normalizes loopback IPs to localhost in its Request URL.
  const origin = `https://${framework === 'next' ? 'localhost' : '127.0.0.1'}:${(server.address() as { port: number }).port}`;
  cleanup.push(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
  async function close() { for (const fn of cleanup.reverse()) await fn(); await rm(directory, { recursive: true, force: true }); }
  try {
    if (framework === 'vue' || framework === 'react') {
      const storage = createSqliteStorage(':memory:'); cleanup.push(async () => storage.close?.());
      const auth = createGhostlinkServer({ origin, loginUri: origin + '/login', storage, networks: ['mainnet', 'testnet-10'] });
      const handler = createNodeHandler(auth);
      const vite = await viteServer({ configFile: false, root: join(root, 'examples/vue'), plugins: [vue(), react()],
        resolve: { alias: [
          { find: /^@ghostdagger\/ghostlink-core$/, replacement: join(root, 'packages/ghostlink-core/src/index.ts') },
          { find: /^@ghostdagger\/ghostlink-vue$/, replacement: join(root, 'packages/ghostlink-vue/src/index.ts') },
          { find: /^@ghostdagger\/ghostlink-react$/, replacement: join(root, 'packages/ghostlink-react/src/index.tsx') },
        ] }, server: { middlewareMode: true, hmr: false, fs: { allow: [root] } } });
      cleanup.push(() => vite.close());
      serve = async (req, res) => {
        try {
          if (req.headers.host !== new URL(origin).host) { res.writeHead(400).end(); return; }
          if (req.url?.startsWith('/auth/ghostlink/')) { await handler(req, res); return; }
          if (req.url === '/api/private') {
            const session = await auth.getSession(new Request(origin + '/api/private', { headers: { cookie: req.headers.cookie ?? '' } }));
            res.writeHead(session ? 200 : 401, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify({ accountId: session?.accountId ?? null })); return;
          }
          vite.middlewares(req, res, () => res.writeHead(404).end());
        } catch { res.writeHead(500).end(); }
      };
    } else {
      const port = await unusedPort();
      const env = { ...process.env, PORT: String(port), HOST: '127.0.0.1', NITRO_HOST: '127.0.0.1', NODE_OPTIONS: '', VERCEL: '', DATABASE_URL: '', GHOSTLINK_ORIGIN: origin, GHOSTLINK_DATABASE: join(directory, 'sessions.sqlite') };
      let args = [join(root, 'website/.output/server/index.mjs')];
      let cwd = join(root, 'website');
      if (framework === 'next') {
        const connectionString = process.env.GHOSTLINK_TEST_DATABASE_URL;
        if (!connectionString) throw new Error('Set GHOSTLINK_TEST_DATABASE_URL to an isolated local Postgres database.');
        const pool = new Pool({ connectionString });
        const schema = `kasten_${randomUUID().replaceAll('-', '')}`;
        const proxy = await startNeonProxy(connectionString);
        await migratePostgresStorage(pool, { schema });
        cleanup.push(async () => { await pool.query(`DROP SCHEMA "${schema}" CASCADE`); await pool.end(); await proxy.close(); });
        Object.assign(env, { DATABASE_URL: connectionString, GHOSTLINK_DATABASE_SCHEMA: schema, GHOSTLINK_TEST_WS_PROXY: proxy.address, NODE_OPTIONS: `--import=${join(root, 'tests/vercel/neon-preload.mjs')}` });
        cwd = join(root, 'examples/vercel-neon');
        // Next must construct Request URLs using the public HTTPS authority, not
        // the internal proxy port. Keep the application's origin checks intact.
        args = [join(root, 'tests/kasten/next-server.mjs')];
      }
      const child = spawn(process.execPath, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
      let log = ''; child.stdout.on('data', data => { log += data; }); child.stderr.on('data', data => { log += data; });
      cleanup.push(async () => { if (child.exitCode === null && child.signalCode === null) { const exited = new Promise<void>(resolve => child.once('exit', () => resolve())); child.kill('SIGTERM'); await exited; } });
      serve = (req, res) => {
        const upstream = request({ hostname: '127.0.0.1', port, path: req.url, method: req.method, headers: { ...req.headers, 'x-forwarded-proto': 'https', 'x-forwarded-host': new URL(origin).host } }, response => { res.writeHead(response.statusCode ?? 502, response.headers); response.pipe(res); });
        upstream.on('error', () => res.writeHead(502).end()); req.pipe(upstream);
      };
      let ready = false;
      for (let attempt = 0; attempt < 60; attempt++) {
        if (child.exitCode !== null) throw new Error(`Framework exited: ${log}`);
        try { ready = (await fetch(`http://127.0.0.1:${port}/`, { headers: { Host: new URL(origin).host } })).ok; } catch { /* Starting. */ }
        if (ready) break;
        await new Promise(resolve => setTimeout(resolve, 250));
      }
      if (!ready) throw new Error(`Framework did not start: ${log}`);
    }
    return { origin, spki, close };
  } catch (error) { await close(); throw error; }
}
