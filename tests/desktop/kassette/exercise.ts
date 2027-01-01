// Only this driver runs in the SDK test workspace. The app, merchant and hosted
// page resolve their dependencies from the isolated npm and Cargo installations.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, X509Certificate } from 'node:crypto';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { chromium, expect, type Page } from '@playwright/test';
import { keyAccount } from '../../fixtures/keys.js';
import { injectWallet } from '../../browser/helpers.js';

const root = process.argv[2]!;
assert(root && dirname(root) === tmpdir() && /^ghostlink-consumer-[\w-]{6}$/.test(basename(root)),
  'Use the external consumer runner.');
const bundle = 'Kassette Pilot.app';
const installed = join(root, 'Applications', bundle);
const app = join(installed, 'Contents/MacOS/kassette');
const { merchant } = await import(pathToFileURL(join(root, 'merchant.ts')).href);
const certificate = join(root, 'cert.pem');
writeFileSync(join(root, 'tls.cnf'), [
  '[req]', 'distinguished_name=dn', 'prompt=no', 'x509_extensions=ext', '[dn]', 'CN=localhost',
  '[ext]', 'subjectAltName=DNS:localhost,IP:127.0.0.1', 'basicConstraints=critical,CA:FALSE', 'extendedKeyUsage=serverAuth',
].join('\n') + '\n');
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-config', 'tls.cnf',
  '-keyout', 'key.pem', '-out', 'cert.pem'], { cwd: root, stdio: 'ignore' });
const tls = { cert: readFileSync(certificate), key: readFileSync(join(root, 'key.pem')) };
const spki = createHash('sha256').update(new X509Certificate(tls.cert).publicKey.export({ type: 'spki', format: 'der' })).digest('base64');
const network = 'testnet-10';
const owner = 'kaspa:' + network + ':' + keyAccount(undefined, network).address.split(':')[1];
const addresses = ['2', '3'].map(value => keyAccount(value.padStart(64, '0'), network).address);
const service = await merchant(tls, owner, addresses);

async function launch(guest: boolean, page: Page, resume = false) {
  const order = guest ? service.guest : service.account;
  const child = spawn(app, [], { cwd: root, timeout: 60_000, stdio: ['pipe', 'pipe', 'ignore'] });
  const exit = new Promise<number | null>(ok => {
    child.once('error', () => ok(null));
    child.once('close', ok);
  });
  child.stdin.on('error', () => { /* The pipe closes if the native test exits early. */ });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  async function ready(phase: string) {
    assert.ok((await lines.next()).value === 'ready', 'Unexpected app result for ' + phase);
  }
  function step(phase: string) {
    child.stdin.write(phase + '\n');
    return ready(phase);
  }
  async function handoff(action: string, kind: string) {
    child.stdin.write(action + '\n');
    const link = (await lines.next()).value;
    assert.ok(typeof link === 'string' && link.startsWith(service.origin + '/desktop#' + kind + '='), 'Missing ' + kind + ' handoff');
    if (action === 'cancel') return;
    await page.goto(link).catch(() => { throw new Error('Handoff navigation failed'); });
  }
  const click = (name: string) => page.getByRole('button', { name, exact: true }).click();
  try {
    child.stdin.write([service.origin, certificate, order.id, guest ? service.guestToken : ''].join('\n') + '\n');
    assert.ok((await lines.next()).value === (resume ? '0.0.2' : '0.0.1'), 'Unexpected app version');
    await ready('startup');
    if (!guest) {
      await handoff('cancel', 'request');
      await ready('cancel');
      await handoff('deny', 'request');
      await click('Deny');
      await ready('deny');
      await handoff('login', 'request');
      await click('Kasten');
      await click('Sign in with wallet');
      await click('Approve sign-in');
      await expect(page.locator('body')).toContainText('Return to the desktop app');
      await ready('login and restore');
    }
    if (!resume) {
      if (guest) await page.route('**/guest-payments/report', route => route.abort());
      await handoff('start', guest ? 'guest' : 'payment');
      await ready('order');
      await expect(page.locator('#amount')).toContainText('200000000');
      await expect(page.locator('#to-address')).toHaveText(order.recipient);
      await click('Kasten');
      await expect(page.locator('#title')).toHaveText('Confirm payment');
      await page.evaluate(() => {
        const test = window as any;
        test.sends = [];
        test.kasten.sendKaspa = async (terms: unknown) => {
          test.sends.push(terms);
          return ['a'.repeat(64), 'b'.repeat(64)];
        };
      });
      await click('Continue in wallet');
      await expect(page.locator('#title')).toHaveText(guest ? 'Payment status unknown' : 'Payment submitted');
      assert.deepEqual(await page.evaluate(() => (window as any).sends),
        [{ address: order.recipient, amountSompi: order.amount, network }]);
      await step('pending');
      assert.equal(service.delivered(), guest ? 1 : 0);
    }
    if (!guest || resume) {
      const at = Date.now();
      for (const [depth, expected, grant] of [
        [9, 'confirming', false], [10, 'confirmed', true], [null, 'reorged', false], [11, 'confirmed', false],
      ] as const) {
        const result = await service.observe(order, depth, at);
        assert.equal(result?.verification.status, expected);
        assert.equal(result?.newlyGranted, grant);
        await step(expected);
        if (expected === 'confirmed') await step(expected);
        assert.equal(service.delivered(), (guest ? 1 : 0) + Number(depth !== 9));
      }
      if (!guest) await step('logout');
    }
    child.stdin.end('quit\n');
    assert.equal(await exit, 0);
  } finally {
    if (child.exitCode === null) child.kill();
    await exit;
  }
}

try {
  const browser = await chromium.launch({ args: ['--ignore-certificate-errors-spki-list=' + spki] });
  try {
    for (const guest of [false, true]) {
      const page = await browser.newPage();
      page.setDefaultTimeout(6000);
      await page.addInitScript('window.__name = fn => fn');
      await injectWallet(page, 'kasten', 'normal', network);
      await page.addInitScript(() => {
        window.addEventListener('DOMContentLoaded', () => {
          (window as any).kasten.capabilities = { paymentOutcomes: true };
        });
      });
      await launch(guest, page);
      if (guest) {
        // The original process has exited. Replace only the throwaway bundle.
        renameSync(installed, join(root, 'Original.app'));
        renameSync(join(root, 'Update', bundle), installed);
        execFileSync('codesign', ['--verify', '--deep', '--strict', installed]);
        await launch(true, page, true);
      }
      await page.close();
      console.log(guest ? 'Guest report loss and app replacement passed.' : 'Account cancellation, denial, login, restore and logout passed.');
    }
    assert.equal(service.delivered(), 2);
    writeFileSync(join(root, 'scenarios.json'), JSON.stringify({
      chromium: browser.version(), provider: 'simulated Kasten', history: 'synthetic',
      account: ['cancelled', 'denied', 'authenticated', 'restored', 'submitted', 'signed out'],
      guest: ['report lost', 'bundle replaced', 'order resumed'],
      observations: ['pending', 'confirming', 'confirmed', 'reorged', 'confirmed'],
      distinctOrders: 2, fixtureDeliveries: service.delivered(),
    }), { flag: 'wx' });
    console.log('Both orders withheld before confirmation, suspended on reorg and delivered exactly once.');
  } finally { await browser.close(); }
} finally { await service.close(); }
