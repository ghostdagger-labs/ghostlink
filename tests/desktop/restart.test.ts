import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, X509Certificate } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { chromium, expect } from '@playwright/test';
import { startHost } from '../../examples/desktop/server.js';
import { injectWallet } from '../browser/helpers.js';
import { keyAccount } from '../fixtures/keys.js';

const keyring = process.env.GHOSTLINK_RUN_KEYRING_PROBE === '1';
const native = resolve(process.env.CARGO_TARGET_DIR ?? 'crates/ghostlink-desktop/target',
  'debug/examples/restart_test' + (process.platform === 'win32' ? '.exe' : ''));
const accountId = 'kaspa:testnet-10:' + keyAccount(undefined, 'testnet-10').address.split(':')[1];

function driver(origin: string, certificate: string) {
  const child = spawn(native, [origin, certificate, accountId, keyring ? 'keyring' : 'memory'],
    { stdio: ['pipe', 'pipe', 'inherit'], timeout: 60_000 });
  const done = new Promise<number | null>(ok => {
    child.once('error', () => ok(null));
    child.once('close', ok);
  });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  return {
    async run(step: string, login?: (link: string) => Promise<void>) {
      child.stdin.write(step + '\n');
      if (login) {
        const link = (await lines.next()).value;
        assert.ok(typeof link === 'string' && link.startsWith(origin + '/desktop#request='), 'Missing native handoff');
        await login(link);
      }
      assert.ok((await lines.next()).value === 'ok', 'Native restart check failed at ' + step);
    },
    async close(interrupted = false) {
      if (interrupted) child.kill();
      else child.stdin.end();
      const result = await done;
      if (!interrupted) assert.equal(result, 0, 'Native driver failed');
    },
  };
}

test(keyring ? 'OS credential survives process exit and retries offline logout after restart'
  : 'In-memory credential retries offline logout across HTTPS service restart', { timeout: 120_000 }, async t => {
  if (keyring) assert.equal(process.env.GITHUB_ACTIONS, 'true', 'Use a disposable CI runner for the OS check');
  const directory = await mkdtemp(join(tmpdir(), 'ghostlink-restart-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const certificate = join(directory, 'cert.pem');
  await writeFile(join(directory, 'tls.cnf'), [
    '[req]', 'distinguished_name=dn', 'prompt=no', 'x509_extensions=ext', '[dn]', 'CN=localhost',
    '[ext]', 'subjectAltName=DNS:localhost,IP:127.0.0.1', 'basicConstraints=critical,CA:FALSE', 'extendedKeyUsage=serverAuth',
  ].join('\n') + '\n');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-config', 'tls.cnf',
    '-keyout', 'key.pem', '-out', 'cert.pem'], { cwd: directory, stdio: 'ignore' });
  // The ephemeral leaf also isolates the OS credential namespace.
  const tls = { cert: await readFile(certificate), key: await readFile(join(directory, 'key.pem')) };
  const spki = createHash('sha256').update(new X509Certificate(tls.cert).publicKey.export({ type: 'spki', format: 'der' })).digest('base64');
  const database = join(directory, 'service.sqlite');
  const start = (port: number) => startHost(tls, port, { database, payments: { resolveOrder: () => null } });
  let host: Awaited<ReturnType<typeof startHost>> | undefined = await start(0);
  const { origin } = host;
  const port = Number(new URL(origin).port);
  function sessions() {
    const db = new DatabaseSync(database, { readOnly: true });
    try { return db.prepare('SELECT count(*) AS total FROM desktop_sessions').get()?.total; }
    finally { db.close(); }
  }

  async function login(link: string) {
    const browser = await chromium.launch({ args: ['--ignore-certificate-errors-spki-list=' + spki] });
    try {
      const page = await browser.newPage();
      page.setDefaultTimeout(6000);
      await page.addInitScript('window.__name = fn => fn');
      await injectWallet(page, 'kasten', 'normal', 'testnet-10');
      await page.goto(link).catch(() => { throw new Error('Could not open fixture approval page'); });
      for (const name of ['Kasten', 'Sign in with wallet', 'Approve sign-in']) {
        await page.getByRole('button', { name, exact: true }).click();
      }
      await expect(page.locator('body')).toContainText('Return to the desktop app');
    } finally { await browser.close(); }
  }

  // CI starts the same executable afresh for every step. Local runs deliberately
  // keep a single in-memory client and make no OS credential calls.
  let client: ReturnType<typeof driver> | undefined;
  async function run(step: string) {
    client ??= driver(origin, certificate);
    await client.run(step, step === 'login' ? login : undefined);
    if (keyring || step === 'absent') {
      await client.close();
      client = undefined;
    }
  }
  try {
    await run('login');
    await run('restore');
    await host.close();
    host = undefined;
    await run('offline');
    assert.equal(sessions(), 1);
    host = await start(port);
    assert.equal(host.origin, origin);
    assert.equal(sessions(), 1);
    await run('retry');
    assert.equal(sessions(), 0);
    await host.close();
    host = undefined;
    await run('absent');
  } catch (error) {
    await client?.close(true);
    if (keyring) {
      host ??= await start(port);
      client = undefined;
      await run('cleanup');
    }
    throw error;
  } finally { await host?.close(); }
});
