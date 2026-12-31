import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, X509Certificate } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { after, before, test } from 'node:test';
import { chromium, expect, type Browser } from '@playwright/test';
import { startHost } from '../../examples/desktop/server.js';
import { injectWallet } from '../browser/helpers.js';
import { keyAccount } from '../fixtures/keys.js';

let directory: string;
let browser: Browser;
let spki: string;
let host: Awaited<ReturnType<typeof startHost>>;
const account = keyAccount(undefined, 'testnet-10');
const accountId = 'kaspa:testnet-10:' + account.address.split(':')[1];
const native = resolve(process.env.CARGO_TARGET_DIR ?? 'crates/ghostlink-desktop/target',
  'debug/examples/hosted_test' + (process.platform === 'win32' ? '.exe' : ''));

before(async () => {
  directory = await mkdtemp(join(tmpdir(), 'ghostlink-desktop-'));
  // Trust one ephemeral certificate in this test process only.
  await writeFile(join(directory, 'tls.cnf'), [
    '[req]', 'distinguished_name=dn', 'prompt=no', 'x509_extensions=ext', '[dn]', 'CN=localhost',
    '[ext]', 'subjectAltName=DNS:localhost,IP:127.0.0.1', 'basicConstraints=critical,CA:FALSE', 'extendedKeyUsage=serverAuth',
  ].join('\n') + '\n');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-config', 'tls.cnf',
    '-keyout', 'key.pem', '-out', 'cert.pem'], { cwd: directory, stdio: 'ignore' });
  const cert = await readFile(join(directory, 'cert.pem'));
  spki = createHash('sha256').update(new X509Certificate(cert).publicKey.export({ type: 'spki', format: 'der' })).digest('base64');
  host = await startHost({ cert, key: await readFile(join(directory, 'key.pem')) }, 0);
  browser = await chromium.launch({ args: ['--ignore-certificate-errors-spki-list=' + spki] });
});
after(async () => {
  await browser?.close();
  await host?.close();
  if (directory) await rm(directory, { recursive: true, force: true });
});

test('bundled Tauri UI handles fallback, cancellation, session checks and logout via simulated IPC', { timeout: 20_000 }, async t => {
  const page = await browser.newPage({ viewport: { width: 370, height: 540 } });
  t.after(() => page.close());
  page.setDefaultTimeout(4000);
  const errors: string[] = [];
  page.on('pageerror', e => errors.push(e.name));
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    const path = url.pathname === '/' ? '/index.html' : url.pathname;
    if (url.origin !== 'https://desktop.invalid' || !/^\/(index\.html|assets\/[a-zA-Z0-9_-]+\.(css|js))$/.test(path)) {
      errors.push('unexpected WebView request');
      return route.abort();
    }
    return route.fulfill({ path: resolve('examples/desktop/dist', path.slice(1)) });
  });
  await page.addInitScript(({ address, accountId }) => {
    // tsx can emit this helper in function bodies serialized by Playwright.
    (window as any).__name = (fn: unknown) => fn;
    let signedIn = false;
    let cancel: () => void;
    let first = true;
    const identity = {
      accountId, address, network: 'testnet-10', chainId: 'kaspa:testnet-10',
      issuedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 300_000).toISOString(),
      idleExpiresAt: new Date(Date.now() + 120_000).toISOString(),
    };
    (window as any).__TAURI__ = { core: {
      Channel: class {},
      async invoke(command: string, args: any) {
        switch (command) {
          case 'configuration': return { origin: 'https://login.example', network: identity.network };
          case 'session': return signedIn ? identity : null;
          case 'login':
            args.progress.onmessage({ opened: !first, expiresAt: identity.expiresAt });
            if (first) {
              first = false;
              return new Promise((_, reject) => { cancel = () => reject('Sign-in cancelled.'); });
            }
            signedIn = true;
            return identity;
          case 'copy_link': return null;
          case 'cancel_login': cancel(); return null;
          case 'check_api': return signedIn ? accountId : null;
          case 'logout': signedIn = false; return null;
          default: throw new Error('Unexpected command');
        }
      },
    } };
  }, { address: account.address, accountId });
  await page.goto('https://desktop.invalid/');
  const click = (name: string) => page.getByRole('button', { name, exact: true }).click();
  await click('Continue in browser');
  await expect(page.locator('#title')).toHaveText('Open the sign-in link');
  await click('Copy sign-in link');
  await expect(page.locator('#notice')).toContainText('Link copied');
  await click('Cancel');
  await expect(page.getByRole('alert')).toHaveText('Sign-in cancelled.');
  await click('Continue in browser');
  await expect(page.locator('#address')).toHaveText(account.address);
  await click('Test protected API');
  await expect(page.locator('#notice')).toContainText('verified your desktop session');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await click('Sign out');
  await expect(page.locator('#address')).toBeEmpty();
  await expect(page.locator('#title')).toHaveText('Sign in with Kaspa');
  assert.deepEqual(errors, []);
});

const cases = ['kasten', 'kasware', 'kastle', 'deny', 'deny-after-signature'] as const;
for (const scenario of cases) {
  test('Rust → hosted browser → loopback → protected API: ' + scenario, { timeout: 30_000 }, async t => {
    const wallet = scenario === 'deny' || scenario === 'deny-after-signature' ? 'kasten' : scenario;
    const denied = scenario === 'deny' || scenario === 'deny-after-signature';
    const page = await browser.newPage({ viewport: { width: scenario === 'kastle' ? 385 : 1040, height: 850 } });
    page.setDefaultTimeout(4000);
    const child = spawn(native, [host.origin, join(directory, 'cert.pem'), denied ? 'deny' : accountId],
      { stdio: ['ignore', 'pipe', 'inherit'], timeout: 25_000 });
    const done = new Promise<number | null>((ok, fail) => {
      child.on('exit', ok);
      child.on('error', fail);
    });
    t.after(async () => { if (child.exitCode === null) child.kill(); await page.close(); });
    const lines = createInterface({ input: child.stdout });
    const launch = await Promise.race([
      lines[Symbol.asyncIterator]().next().then(line => line.value as string),
      done.then(() => undefined),
    ]);
    assert.ok(launch && launch.startsWith(host.origin + '/desktop#request='), 'Native client failed to start');
    // tsx emits a function-name helper inside the shared wallet fixture.
    // Playwright serializes the fixture without its module scope.
    await page.addInitScript('window.__name = fn => fn');
    await injectWallet(page, wallet, 'normal', 'testnet-10');
    const errors: string[] = [];
    page.on('pageerror', e => errors.push(e.name));
    await page.goto(launch, { waitUntil: 'domcontentloaded' }).catch(() => { throw new Error('Could not open the hosted approval page.'); });
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    await expect(button('Deny')).toBeVisible();
    assert.equal(page.url(), host.origin + '/desktop');
    assert.deepEqual(await page.evaluate(() => (window as any).__walletCalls), []);
    if (scenario === 'deny') {
      await button('Deny').click();
    } else {
      await button({ kasware: 'KasWare', kastle: 'Kastle', kasten: 'Kasten' }[wallet]).click();
      await expect(page.locator('#address')).toHaveText(account.address);
      await button('Sign in with wallet').click();
      await expect(button('Approve sign-in')).toBeVisible();
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      const calls: string[] = await page.evaluate(() => (window as any).__walletCalls);
      assert.deepEqual(calls, wallet === 'kasten' ? ['requestAccounts', 'signIn'] : ['signMessage']);
      assert.equal(await page.evaluate(() => localStorage.getItem('ghostlink:last-wallet')), null);
      assert.equal(await page.evaluate(async () => (await (await fetch('/auth/ghostlink/session')).json()).session), null);
      await button(denied ? 'Deny' : 'Approve sign-in').click();
    }
    await expect(page.locator('body')).toContainText('Return to the desktop app');
    assert.equal(new URL(page.url()).search, '');
    assert.equal(await done, 0, 'Native exchange, session, API, or logout failed');
    assert.deepEqual(errors, []);
  });
}

if (process.env.KASTEN_RELEASE_ZIP) test('Kasten 0.3.0 ZIP → signed Testnet 10 desktop login', { timeout: 60_000 }, async t => {
  const { kastenFixture } = await import('./kasten.js');
  const fixture = await kastenFixture(join(directory, 'profile'), spki);
  t.after(fixture.close);
  const child = spawn(native, [host.origin, join(directory, 'cert.pem'), 'extension'], {
    stdio: ['pipe', 'pipe', 'inherit'], timeout: 45_000,
  });
  t.after(() => { if (child.exitCode === null) child.kill(); });
  const done = new Promise<number | null>((ok, fail) => { child.on('exit', ok); child.on('error', fail); });
  const lines = createInterface({ input: child.stdout });
  const launch = (await lines[Symbol.asyncIterator]().next()).value;
  assert.ok(launch && launch.startsWith(host.origin + '/desktop#request='));
  await fixture.page.goto(launch).catch(() => { throw new Error('Could not open the hosted approval page.'); });
  const address = await fixture.signIn();
  child.stdin.end('kaspa:testnet-10:' + address.split(':')[1] + '\n');
  await fixture.page.getByRole('button', { name: 'Approve sign-in', exact: true }).click();
  await expect(fixture.page.locator('body')).toContainText('Return to the desktop app');
  assert.equal(await done, 0);
});
