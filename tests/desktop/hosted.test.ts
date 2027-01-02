import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, X509Certificate } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { after, before, test } from 'node:test';
import { chromium, expect, type Browser, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { startHost } from '../../examples/desktop/server.js';
import { createDesktopGuestCredential } from '../../packages/ghostlink-server/dist/index.js';
import type { DesktopVerificationConfig, KaspaPaymentSnapshot } from '../../packages/ghostlink-server/dist/index.js';
import { injectWallet } from '../browser/helpers.js';
import { keyAccount } from '../fixtures/keys.js';

let directory: string;
let browser: Browser;
let spki: string;
let host: Awaited<ReturnType<typeof startHost>>;
const account = keyAccount(undefined, 'testnet-10');
const recipient = keyAccount('2'.padStart(64, '0'), 'testnet-10').address;
const ids = ['a'.repeat(64), 'b'.repeat(64)];

async function audit(page: Page) {
  const { violations } = await new AxeBuilder({ page }).analyze();
  // Keep addresses, link fragments and message contents out of test diagnostics.
  assert.deepEqual(violations.map(({ id, nodes }) => [id, nodes.map(n => n.target)]), []);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
}

async function testService(name: string, verification?: DesktopVerificationConfig, guestHash?: string,
  network: typeof account.network = 'testnet-10') {
  const recipient = keyAccount('2'.padStart(64, '0'), network).address;
  const cert = await readFile(join(directory, 'cert.pem'));
  return startHost({ cert, key: await readFile(join(directory, 'key.pem')) }, 0, {
    database: join(directory, name + '.sqlite'),
    payments: {
      verification,
      resolveGuestOrder: guestHash ? ({ orderId }) => orderId === name
        ? { network, amountSompi: 123456789n, toAddress: recipient, tokenHash: guestHash,
          tokenExpiresAt: Date.now() + 300_000 } : null : undefined,
      resolveOrder: guestHash ? undefined : ({ orderId }) => orderId.startsWith('test-')
        ? { network, amountSompi: 123456789n, toAddress: recipient } : null,
    },
  }, network);
}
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
  host = await testService('login');
  browser = await chromium.launch({ args: ['--ignore-certificate-errors-spki-list=' + spki] });
});
after(async () => {
  await browser?.close();
  await host?.close();
  if (directory) await rm(directory, { recursive: true, force: true });
});

test('bundled Tauri UI handles fallback, cancellation, session checks and logout via simulated IPC', { timeout: 30_000 }, async t => {
  const context = await browser.newContext({ viewport: { width: 370, height: 540 } });
  t.after(() => context.close());
  const page = await context.newPage();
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
    let configuration = 0;
    let apiCalls = 0;
    let checks = 0;
    const commands: string[] = (window as any).__commands = [];
    const issued = Date.now();
    const identity = {
      accountId, address, network: 'testnet-10', chainId: 'kaspa:testnet-10',
      issuedAt: new Date(issued).toISOString(), expiresAt: new Date(issued + 300_000).toISOString(),
      idleExpiresAt: new Date(issued + 120_000).toISOString(),
    };
    const payment = {
      clientId: 'ghostlink-desktop', orderId: 'example', network: identity.network, accountId, fromAddress: address,
      toAddress: address, amountSompi: '123456789', createdAt: identity.issuedAt, expiresAt: identity.expiresAt,
      updatedAt: identity.issuedAt, status: 'pending', transactionIds: [], walletId: null,
    };
    (window as any).__TAURI__ = { core: {
      Channel: class {},
      async invoke(command: string, args: any) {
        commands.push(command);
        switch (command) {
          case 'configuration':
            if (++configuration === 1) throw new Error('sensitive native exception');
            return { origin: 'https://login.example', network: identity.network, guestCheckout: true };
          case 'plugin:ghostlink|desktop_capabilities': return { protocolVersion: 1, accountPayments: true, guestPayments: true };
          case 'plugin:ghostlink|session':
            (window as any).__readSession = true;
            return signedIn ? identity : null;
          case 'plugin:ghostlink|login':
            args.progress.onmessage({ opened: !first, expiresAt: identity.expiresAt });
            if (first) {
              first = false;
              return new Promise((_, reject) => { cancel = () => reject('CANCELLED'); });
            }
            signedIn = true;
            return identity;
          case 'plugin:ghostlink|copy_link':
          case 'plugin:ghostlink|copy_guest_payment_link':
          case 'plugin:ghostlink|copy_payment_link':
            // Only the second explicit attempt succeeds. Never use the real clipboard.
            if (command !== 'plugin:ghostlink|copy_link' && args.orderId !== payment.orderId) throw new Error();
            if (commands.filter(name => name === command).length !== 2) throw 'CLIPBOARD_UNAVAILABLE';
            return null;
          case 'plugin:ghostlink|guest_payment_status': return { payment: null };
          case 'plugin:ghostlink|start_guest_payment': {
            if (args.orderId !== 'example' || signedIn) throw new Error();
            const { accountId: _account, fromAddress: _from, ...receipt } = payment;
            return { opened: true, payment: { ...receipt, kind: 'guest' } };
          }
          case 'plugin:ghostlink|start_payment':
            if (args.orderId !== payment.orderId) throw new Error();
            return { payment, opened: false };
          case 'plugin:ghostlink|payment_status':
            checks++;
            if (checks === 3) throw new Error('sensitive native exception');
            if (checks === 4) return { payment: null };
            return { payment: {
            ...payment, status: 'submitted', walletId: 'kasten', transactionIds: ['1'.repeat(64)],
            ...(checks === 1 ? {} : { verification: {
              status: 'confirmed', transactionId: '2'.repeat(64), acceptingBlockHash: '3'.repeat(64),
              blueScoreDepth: 10, requiredBlueScoreDepth: 10, grantedAt: identity.issuedAt, checkedAt: identity.issuedAt,
            } }),
          } };
          case 'plugin:ghostlink|cancel_login': cancel(); return null;
          case 'check_api':
            if (++apiCalls === 1) throw new Error('sensitive native exception');
            return signedIn ? accountId : null;
          case 'plugin:ghostlink|logout': signedIn = false; return null;
          default: throw new Error('Unexpected command');
        }
      },
    } };
  }, { address: account.address, accountId });
  await page.goto('https://desktop.invalid/');
  const click = (name: string) => page.getByRole('button', { name, exact: true }).click();
  async function checkClipboard(command: 'copy_link' | 'copy_guest_payment_link' | 'copy_payment_link') {
    const login = command === 'copy_link';
    const button = page.getByRole('button', { name: login ? 'Copy sign-in link' : 'Copy payment link' });
    const commands = () => page.evaluate(() => (window as any).__commands as string[]);
    const start = (await commands()).length;
    await page.emulateMedia({ forcedColors: 'active' });
    // From the heading, tab past Cancel or the order field, Back and Check status.
    for (let i = 0; i < (login ? 2 : 4); i++) await page.keyboard.press('Tab');
    for (const allowed of [false, true, false]) {
      await expect(button).toBeFocused();
      await page.keyboard.press('Enter');
      if (allowed) {
        await expect(page.locator('#notice')).toContainText(/link copied/i);
        await expect(page.getByRole('alert')).toBeEmpty();
      } else {
        await expect(page.getByRole('alert')).toContainText('Clipboard unavailable');
        await expect(page.locator('#notice')).toBeEmpty();
      }
    }
    await expect(button).toBeFocused();
    // A copy failure cannot restart login, open another order or invoke a fallback command.
    assert.deepEqual((await commands()).slice(start), Array(3).fill('plugin:ghostlink|' + command));
    await page.emulateMedia({ forcedColors: 'none' });
  }
  await expect(page.locator('#title')).toHaveText('Desktop connection unavailable');
  await expect(page.locator('body')).not.toContainText('sensitive native exception');
  await expect(page.locator('#logout')).toBeHidden();
  await page.keyboard.press('Tab');
  await expect(page.locator('#retry')).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.locator('#title')).toHaveText('Sign in with Kaspa');
  await audit(page);
  await page.keyboard.press('Tab');
  await page.keyboard.press('Tab');
  await expect(page.locator('#guest')).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByLabel('Order ID')).toBeFocused();
  await page.getByLabel('Order ID').fill('invalid id');
  await click('Review in browser');
  await expect(page.getByLabel('Order ID')).toHaveAttribute('aria-invalid', 'true');
  await expect(page.getByLabel('Order ID')).toBeFocused();
  await expect(page.getByRole('alert')).toContainText('Enter an order ID');
  await audit(page);
  await page.getByLabel('Order ID').fill('example');
  await page.keyboard.press('Enter');
  await expect(page.locator('#notice')).toContainText('No payment found');
  await expect(page.locator('#error')).toBeEmpty();
  await click('Review in browser');
  await expect(page.locator('#payer')).toContainText('Guest wallet');
  await expect(page.locator('#identity')).toBeHidden();
  await checkClipboard('copy_guest_payment_link');
  await click('Back to sign-in');
  assert.equal(await page.evaluate(() => (window as any).__readSession), undefined);
  await click('Continue in browser');
  await expect(page.locator('#title')).toHaveText('Open the sign-in link');
  await audit(page);
  await checkClipboard('copy_link');
  await click('Cancel');
  await expect(page.getByRole('alert')).toHaveText('Sign-in cancelled.');
  await click('Continue in browser');
  await expect(page.locator('#address')).toHaveText(account.address);
  await click('Test protected API');
  await expect(page.getByRole('alert')).toContainText('Could not verify access');
  await expect(page.locator('body')).not.toContainText('sensitive native exception');
  await click('Retry');
  await click('Test protected API');
  await expect(page.locator('#notice')).toContainText('verified your desktop session');
  await click('Payment orders');
  await page.getByLabel('Order ID').fill('example');
  await click('Review in browser');
  await expect(page.locator('#total')).toContainText('1.23456789 KAS');
  await expect(page.locator('#review')).toBeHidden();
  await checkClipboard('copy_payment_link');
  await click('Check status');
  await expect(page.locator('#ids')).toHaveText('1'.repeat(64));
  await expect(page.locator('#description')).toContainText('unverified');
  await expect(page.locator('#copy-payment')).toBeHidden();
  await click('Check status');
  await expect(page.locator('#verification-status')).toHaveText('Confirmed at last check');
  await expect(page.locator('#chain-transaction')).toHaveText('2'.repeat(64));
  await expect(page.locator('#ids')).toHaveText('1'.repeat(64));
  await page.locator('#evidence summary').press('Enter');
  await expect(page.locator('#chain-transaction')).toBeVisible();
  await audit(page);
  await click('Check status');
  await expect(page.locator('#title')).toHaveText('Check this order');
  await expect(page.locator('#verification')).toBeHidden();
  await expect(page.locator('#details')).toBeHidden();
  await expect(page.locator('#ids')).toBeEmpty();
  await expect(page.locator('#review')).toBeHidden();
  await expect(page.locator('body')).not.toContainText('sensitive native exception');
  await click('Check status');
  await expect(page.getByRole('alert')).toContainText('No current receipt');
  await expect(page.locator('#review')).toBeHidden();
  await click('Check status');
  await expect(page.locator('#verification-status')).toHaveText('Confirmed at last check');
  await click('Back to account');
  await click('Sign out');
  await expect(page.locator('#address')).toBeEmpty();
  await expect(page.locator('#title')).toHaveText('Sign in with Kaspa');
  assert.deepEqual(errors, []);
});

test('hosted recovery handles delayed discovery, wallet failure, expiry and stale links with a keyboard', { timeout: 20_000 }, async t => {
  const context = await browser.newContext({ viewport: { width: 320, height: 580 }, reducedMotion: 'reduce' });
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(4000);
  await page.clock.install();
  await page.addInitScript('window.__name = fn => fn');
  await page.route('**/auth/ghostlink/session', route => route.fulfill({ json: { csrfToken: 'a'.repeat(64), session: null } }));
  await page.route('**/auth/ghostlink/desktop/inspect', route => route.fulfill({ json: {
    clientId: 'ghostlink-desktop', clientName: 'Desktop', network: 'testnet-10', expiresAt: new Date(Date.now() + 180_000).toISOString(),
  } }));
  await page.goto(host.origin + '/desktop#request=' + 'b'.repeat(64));
  const heading = page.getByRole('heading', { level: 1 });
  await expect(heading).toHaveText('Sign in to Desktop');
  await expect(heading).toBeFocused();
  await audit(page);
  await page.keyboard.press('Tab');
  await expect(page.locator('#refresh')).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('status')).toHaveText('No compatible wallet detected yet.');
  await page.evaluate(() => {
    (window as any).kasware = {
      requestAccounts: async () => { throw { code: 4001 }; }, getAccounts() {}, getNetwork() {}, getPublicKey() {}, signMessage() {},
    };
  });
  await page.keyboard.press('Enter');
  const wallet = page.getByRole('button', { name: 'KasWare', exact: true });
  await expect(wallet).toBeFocused();
  await page.evaluate(() => window.dispatchEvent(new Event('kasware#initialized')));
  await expect(wallet).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('alert')).toContainText('declined');
  await expect(heading).toBeFocused();
  await page.clock.fastForward(185_000);
  await expect(heading).toHaveText('Request expired');
  await expect(page.getByRole('button')).toHaveCount(0);
  await page.reload();
  await expect(heading).toHaveText('Sign-in unavailable');
  await expect(page.getByRole('button')).toHaveCount(0);
  await audit(page);
});

const cases = ['kasten', 'kasware', 'kastle', 'deny', 'deny-after-signature'] as const;
for (const scenario of cases) {
  test('Rust → hosted browser → loopback → protected API: ' + scenario, { timeout: 30_000 }, async t => {
    const wallet = scenario === 'deny' || scenario === 'deny-after-signature' ? 'kasten' : scenario;
    const denied = scenario === 'deny' || scenario === 'deny-after-signature';
    const context = await browser.newContext({ viewport: { width: scenario === 'kastle' ? 385 : 1040, height: 850 } });
    const page = await context.newPage();
    page.setDefaultTimeout(4000);
    const child = spawn(native, [host.origin, join(directory, 'cert.pem'), denied ? 'deny' : accountId],
      { stdio: ['ignore', 'pipe', 'inherit'], timeout: 25_000 });
    const done = new Promise<number | null>((ok, fail) => {
      child.on('exit', ok);
      child.on('error', fail);
    });
    t.after(async () => { if (child.exitCode === null) child.kill(); await context.close(); });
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
      if (scenario === 'kasten') {
        await expect(page.locator('#title')).toBeFocused();
        await page.keyboard.press('Tab');
        await expect(page.locator('summary')).toBeFocused();
        await page.keyboard.press('Enter');
        await page.keyboard.press('Tab');
        await expect(page.locator('#message')).toBeFocused();
        await audit(page);
      }
      await button('Sign in with wallet').click();
      await expect(button('Approve sign-in')).toBeVisible();
      if (scenario === 'kasten') {
        await expect(page.locator('#title')).toBeFocused();
        await audit(page);
      }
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

if (process.env.KASTEN_RELEASE_ZIP) test('Kasten 0.3.0 ZIP → Testnet 10 login, account rejection, logout and guest rejection',
  { timeout: 80_000 }, async t => {
  const { kastenFixture } = await import('./kasten.js');
  const fixture = await kastenFixture(join(directory, 'profile'), spki);
  t.after(fixture.close);
  const { page } = fixture;
  const network = 'testnet-10';
  const accountOrder = 'test-extension', guestOrder = 'guest-extension';
  const guestRecipient = keyAccount('3'.padStart(64, '0'), network).address;
  const credential = createDesktopGuestCredential();
  const tokenExpiresAt = Date.now() + 300_000;
  // Both paths use the same origin and empty wallet. Only the account flow signs in.
  const service = await startHost({
    cert: await readFile(join(directory, 'cert.pem')), key: await readFile(join(directory, 'key.pem')),
  }, 0, {
    database: join(directory, 'extension.sqlite'),
    payments: {
      resolveOrder: ({ orderId }) => orderId === accountOrder
        ? { network, amountSompi: 123456789n, toAddress: recipient } : null,
      resolveGuestOrder: ({ orderId }) => orderId === guestOrder
        ? { network, amountSompi: 123456789n, toAddress: guestRecipient, tokenHash: credential.tokenHash, tokenExpiresAt } : null,
    },
  }, network);
  t.after(() => service.close());
  let popups = 0;
  page.context().on('page', () => { popups++; });
  const requests: string[] = [];
  page.on('request', request => requests.push(new URL(request.url()).pathname));
  const open = (link: string) => page.goto(link).catch(() => { throw new Error('Could not open hosted review.'); });
  let address = '';
  for (const guest of [false, true]) {
    const orderId = guest ? guestOrder : accountOrder;
    const to = guest ? guestRecipient : recipient;
    requests.length = 0;
    const child = spawn(native, [service.origin, join(directory, 'cert.pem'), guest ? 'guest' : 'extension', orderId], {
      stdio: ['pipe', 'pipe', 'inherit'], timeout: 45_000, env: { ...process.env, GHOSTLINK_TEST_NETWORK: network },
    });
    t.after(() => { if (child.exitCode === null) child.kill(); });
    const done = new Promise<number | null>((ok, fail) => { child.on('exit', ok); child.on('error', fail); });
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    if (guest) child.stdin.write(credential.token + '\n');
    else {
      const launch = (await lines.next()).value;
      assert.ok(launch && launch.startsWith(service.origin + '/desktop#request='));
      await open(launch);
      address = await fixture.signIn();
      child.stdin.write('kaspa:testnet-10:' + address.split(':')[1] + '\n');
      await page.getByRole('button', { name: 'Approve sign-in', exact: true }).click();
      await expect(page.locator('body')).toContainText('Return to the desktop app');
      assert.equal(popups, 2, 'Expected only connection and login prompts');
    }
    const link = (await lines.next()).value;
    assert.ok(link && link.startsWith(service.origin + (guest ? '/desktop#guest=' : '/desktop#payment=')));
    const previous = popups;
    await open(link);
    await expect(page.locator('#title')).toHaveText(guest ? 'Review guest payment' : 'Review payment');
    await expect(page.locator('#network')).toHaveText('Kaspa Testnet 10');
    await expect(page.locator('#order-id')).toHaveText(orderId);
    await expect(page.locator('#from-address')).toHaveText(guest ? 'Choose a wallet' : address);
    await expect(page.locator('#to-address')).toHaveText(to);
    await expect(page.locator('#kas')).toHaveText('1.23456789 KAS');
    await expect(page.locator('#sompi')).toHaveText('123456789 sompi');
    await page.getByRole('button', { name: 'Kasten', exact: true }).click();
    await expect(page.locator('#title')).toHaveText('Confirm payment');
    await expect(page.locator('#from-address')).toHaveText(address);
    assert.equal(popups, previous, 'No additional connection or login prompt expected');
    assert.ok(await page.evaluate(async () => {
      const balance = await (window as any).kasten.getBalance();
      return balance.mature === '0' && balance.pending === '0' && balance.outgoing === '0';
    }), 'Disposable wallet must be empty');
    const popup = page.context().waitForEvent('page', p => p.url().includes('approval.html'));
    await page.getByRole('button', { name: 'Continue in wallet', exact: true }).click();
    const prompt = await popup;
    await expect(prompt.getByText('Transaction request', { exact: true })).toBeVisible();
    await expect(prompt.getByText('Testnet 10', { exact: true })).toBeVisible();
    await expect(prompt.getByText(to, { exact: true })).toBeVisible();
    await expect(prompt.getByText(/\b1\.23456789\s*KAS\b/).first()).toBeVisible();
    await expect(prompt.getByRole('button', { name: 'Approve payment', exact: true })).toBeDisabled();
    await prompt.getByRole('button', { name: 'Reject', exact: true }).click();
    await expect(page.locator('#title')).toHaveText('Payment declined');
    await page.goto('about:blank');
    await open(link);
    await expect(page.locator('#title')).toHaveText('Payment unavailable');
    await expect(page.getByRole('button')).toHaveCount(0);
    assert.equal(popups, previous + 1, 'The single-use link must not prompt twice');
    child.stdin.end('status\n');
    const declined = (await lines.next()).value;
    assert.ok(declined);
    const receipt = JSON.parse(declined);
    assert.equal(receipt.orderId, orderId);
    assert.equal(receipt.status, 'rejected');
    assert.equal(receipt.walletId, 'kasten');
    assert.equal(receipt.network, network);
    assert.equal(receipt.amountSompi, '123456789');
    assert.equal(receipt.toAddress, to);
    assert.deepEqual(receipt.transactionIds, []);
    if (guest) {
      assert.equal(receipt.kind, 'guest');
      assert.equal('accountId' in receipt || 'fromAddress' in receipt, false);
      assert.equal(requests.some(path => /\/(challenge|verify|approve|token|payments)(\/|$)/.test(path)), false);
    } else assert.ok(receipt.fromAddress === address);
    // Both drivers require a forbidden entitlement. The account driver also
    // logs out and confirms loss of protected API access before guest checkout.
    assert.equal(await done, 0);
  }
});

const payments = [
  ['kasware', 'submitted'], ['kastle', 'submitted'], ['kasten', 'submitted'], ['kasten', 'denied'],
  ['kasware', 'rejected'], ['kastle', 'unknown'], ['kasten', 'report-lost'],
] as const;
const scenarios = payments.flatMap(([wallet, outcome]) => {
  const networks: (typeof account.network)[] = ['testnet-10'];
  if (outcome === 'submitted') {
    networks.push('mainnet');
    if (wallet === 'kasware') networks.push('testnet-11');
  }
  return networks.flatMap(network => [false, true].map(guest => ({ wallet, outcome, network, guest })));
});
for (const { wallet, outcome, network, guest } of scenarios) {
  test((guest ? 'guest' : 'native') + ' order → hosted wallet → durable receipt: ' + wallet + ' ' + network + ' ' + outcome,
    { timeout: 25_000 }, async t => {
    const account = keyAccount(undefined, network);
    const recipient = keyAccount('2'.padStart(64, '0'), network).address;
    const accountId = 'kaspa:' + network + ':' + account.address.split(':')[1];
    const credential = guest ? createDesktopGuestCredential() : undefined;
    const orderId = (guest ? 'guest-' : 'test-') + wallet + '-' + network + '-' + outcome;
    // Keep per-origin rate limits and stored receipts isolated between scenarios.
    const verify = wallet === 'kasten' && (outcome === 'submitted' || outcome === 'report-lost');
    let evidence: KaspaPaymentSnapshot = { network, blueScore: 100, transactions: [] };
    const host = await testService(orderId, verify ? {
      requiredBlueScoreDepth: 10, source: { inspect: async () => evidence },
    } : undefined, credential?.tokenHash, network);
    t.after(() => host.close());
    const scan = guest && wallet === 'kasten' && network === 'testnet-10' && outcome === 'report-lost';
    const context = await browser.newContext({ viewport: { width: scan ? 320 : 375, height: 850 } });
    const page = await context.newPage();
    page.setDefaultTimeout(4000);
    const child = spawn(native, [host.origin, join(directory, 'cert.pem'), guest ? 'guest' : accountId, orderId, ...(verify ? ['recheck'] : [])],
      { stdio: ['pipe', 'pipe', 'inherit'], timeout: 20_000, env: { ...process.env, GHOSTLINK_TEST_NETWORK: network } });
    const done = new Promise<number | null>((ok, fail) => { child.on('exit', ok); child.on('error', fail); });
    t.after(async () => { if (child.exitCode === null) child.kill(); await context.close(); });
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    if (credential) child.stdin.write(credential.token + '\n');
    const requests: string[] = [];
    page.on('request', request => requests.push(new URL(request.url()).pathname));
    await page.addInitScript('window.__name = fn => fn');
    await injectWallet(page, wallet, 'normal', network);
    const name = { kasware: 'KasWare', kastle: 'Kastle', kasten: 'Kasten' }[wallet];
    const click = (label: string) => page.getByRole('button', { name: label, exact: true }).click();
    if (!guest) {
      const launch = (await lines.next()).value;
      assert.ok(launch && launch.startsWith(host.origin + '/desktop#request='));
      await page.goto(launch).catch(() => { throw new Error('Cannot open sign-in page.'); });
      await click(name);
      await click('Sign in with wallet');
      await click('Approve sign-in');
      await expect(page.locator('body')).toContainText('Return to the desktop app');
    }
    const link = (await lines.next()).value;
    assert.ok(link && link.startsWith(host.origin + (guest ? '/desktop#guest=' : '/desktop#payment=')));
    if (outcome === 'report-lost') await page.route(guest ? '**/guest-payments/report' : '**/payments/report', route => route.abort());
    await page.addInitScript(({ wallet, outcome, ids }) => {
      window.addEventListener('DOMContentLoaded', () => {
        const w = window as any;
        const provider = w[wallet];
        w.sends = [];
        provider.capabilities = { paymentOutcomes: true };
        provider.sendKaspa = async (...args: unknown[]) => {
          w.sends.push(args);
          if (outcome === 'rejected') throw { code: 4001 };
          if (outcome === 'unknown') throw new Error('Interrupted');
          return wallet === 'kasten' ? ids : ids[0];
        };
      }, { once: true });
    }, { wallet, outcome, ids });
    const open = () => page.goto(link).catch(() => { throw new Error('Cannot open payment page.'); });
    await open();
    await expect(page.locator('#title')).toHaveText(guest ? 'Review guest payment' : 'Review payment');
    assert.equal(page.url(), host.origin + '/desktop');
    await expect(page.locator('#amount')).toContainText('1.23456789 KAS');
    await expect(page.locator('#amount')).toContainText('123456789');
    await expect(page.locator('#from-address')).toHaveText(guest ? 'Choose a wallet' : account.address);
    await expect(page.locator('#to-address')).toHaveText(recipient);
    assert.deepEqual(await page.evaluate(() => (window as any).__walletCalls), []);
    const sends = () => page.evaluate(() => (window as any).sends);
    if (outcome === 'denied') {
      await click('Deny');
      await expect(page.locator('#title')).toHaveText('Payment denied');
      assert.deepEqual(await sends(), []);
    } else {
      if (scan) {
        await audit(page);
        await page.evaluate(() => sessionStorage.setItem('ghostlink:fixture:account-lookup', 'empty'));
        await click(name);
        await expect(page.getByRole('alert')).toContainText('Unlock');
        await expect(page.locator('#title')).toBeFocused();
        assert.deepEqual(await sends(), []);
        await page.evaluate(() => sessionStorage.removeItem('ghostlink:fixture:account-lookup'));
      }
      await click(name);
      await expect(page.locator('#title')).toHaveText('Confirm payment');
      await expect(page.locator('#from-address')).toHaveText(account.address);
      assert.deepEqual(await sends(), []);
      if (scan) await audit(page);
      await click('Continue in wallet');
      await expect(page.locator('#title')).toHaveText(outcome === 'submitted' ? 'Payment submitted'
        : outcome === 'rejected' ? 'Payment declined' : 'Payment status unknown');
      assert.deepEqual(await sends(), [wallet === 'kasten'
        ? [{ address: recipient, amountSompi: '123456789', network }]
        : [recipient, 123456789, { priorityFee: 0 }]]);
      if (outcome === 'submitted' || outcome === 'report-lost') {
        await expect(page.locator('#transaction-ids li')).toHaveText(wallet === 'kasten' ? ids : ids.slice(0, 1));
        if (scan) {
          await expect(page.locator('#title')).toBeFocused();
          await page.keyboard.press('Tab');
          await expect(page.locator('#transaction-ids')).toBeFocused();
          await expect(page.getByRole('button')).toHaveCount(0);
          await audit(page);
        }
      }
    }
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    // Test both a fresh navigation and pasting a link over an existing receipt.
    if (outcome !== 'denied') await page.goto('about:blank');
    await open();
    await expect(page.locator('#title')).toHaveText('Payment unavailable');
    assert.deepEqual(await sends(), []);
    if (verify) child.stdin.write('status\n');
    else child.stdin.end('status\n');
    const receipt = (await lines.next()).value;
    assert.ok(receipt);
    const payment = JSON.parse(receipt);
    assert.equal(payment.status, outcome === 'report-lost' ? 'unknown' : outcome);
    assert.equal(payment.orderId, orderId);
    if (guest) {
      assert.equal(payment.kind, 'guest');
      assert.equal('accountId' in payment || 'fromAddress' in payment, false);
      assert.equal(requests.some(path => /\/(challenge|verify|approve|token|payments)(\/|$)/.test(path)), false);
    }
    assert.deepEqual(payment.transactionIds, outcome !== 'submitted' ? [] : wallet === 'kasten' ? ids : ids.slice(0, 1));
    if (verify) {
      assert.equal(payment.verification.status, 'pending');
      const transactionId = 'c'.repeat(64);
      evidence = { network, blueScore: 120, transactions: [{
        transactionId, accepted: true, acceptingBlockHash: 'd'.repeat(64), acceptingBlockBlueScore: 110,
        acceptingBlockTime: Date.parse(payment.createdAt), outputs: [{ address: recipient, amountSompi: 123456789n }],
      }] };
      const results = await host.paymentVerification!.reconcileDue();
      assert.equal(results.length, 1);
      assert.equal(results[0]!.newlyGranted, true);
      child.stdin.end('status\n');
      const updated = (await lines.next()).value;
      assert.ok(updated);
      const confirmed = JSON.parse(updated);
      assert.equal(confirmed.verification.status, 'confirmed');
      assert.equal(confirmed.verification.transactionId, transactionId);
      assert.equal(confirmed.status, payment.status);
      assert.deepEqual(confirmed.transactionIds, payment.transactionIds);
    } else assert.equal(payment.verification, undefined);
    assert.equal(await done, 0);
  });
}
