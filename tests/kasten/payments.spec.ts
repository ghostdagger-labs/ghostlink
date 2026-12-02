import { test, expect, chromium, type Page, type BrowserContext } from '@playwright/test';
import { mkdtemp, rm, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startHarness, unpackRelease } from './harness';
import { expectSignedIn, openAccount } from '../browser/helpers';

const releaseSha256 = '3efbc87ea3b8add83e85454627230897332ee7ac6efc49647b35e03a0bee9036';
const password = 'disposable Ghostlink acceptance password';
async function command(page: Page, name: string, params: Record<string, unknown> = {}): Promise<any> {
  return page.evaluate(async ({ name, params }) => {
    const result = await (globalThis as any).chrome.runtime.sendMessage({ channel: 'kasten.ui', command: 'wallet', params: { command: name, params } });
    if (!result.ok) throw new Error(result.error.message);
    return result.value;
  }, { name, params });
}
async function approval(context: BrowserContext, action: () => Promise<unknown>) {
  const opened = context.waitForEvent('page', page => page.url().includes('approval.html'));
  await action(); const page = await opened; await page.waitForLoadState(); return page;
}
async function status(page: Page) { return page.evaluate(async () => (await fetch('/api/private', { cache: 'no-store' })).status); }

const cases = [
  { framework: 'vue', network: 'mainnet', route: '/' },
  { framework: 'vue', network: 'testnet-10', route: '/' },
  { framework: 'react', network: 'testnet-10', route: '/react.html' },
  { framework: 'nuxt', network: 'mainnet', route: '/demo' },
  { framework: 'nuxt', network: 'testnet-10', route: '/demo' },
  { framework: 'next', network: 'testnet-10', route: '/?network=testnet-10' },
] as const;
for (const { framework, network, route } of cases) test(`${framework} ${network}: 0.3.0 candidate login and Testnet-only payment preflight`, async () => {
  const release = await unpackRelease({ version: '0.3.0', sha256: releaseSha256 });
  const profile = await mkdtemp(join(tmpdir(), 'ghostlink-kasten-profile-'));
  const harness = await startHarness(framework);
  const context = await chromium.launchPersistentContext(profile, { channel: 'chromium', headless: true, viewport: { width: 1280, height: 1000 }, args: [
    `--disable-extensions-except=${release.directory}`, `--load-extension=${release.directory}`, `--ignore-certificate-errors-spki-list=${harness.spki}`,
  ] });
  try {
    const worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker');
    const ui = await context.newPage(); await ui.goto(`chrome-extension://${new URL(worker.url()).host}/popup.html`);
    await expect(ui.getByRole('button', { name: 'Create a wallet', exact: true })).toBeVisible();
    await command(ui, 'draft.patch', { nickname: 'Ghostlink acceptance', password, confirmation: password });
    const draft = await command(ui, 'setup.begin');
    await command(ui, 'draft.patch', { revealed: true, acknowledged: true, picks: Object.fromEntries(draft.verifyIndexes.map((i: number) => [i, draft.mnemonic.split(' ')[i]])) });
    await command(ui, 'setup.finish');
    const state = await command(ui, 'preferences', { network });
    if (state.locked) await command(ui, 'unlock', { walletId: state.walletId, password });
    expect(await ui.evaluate(() => (globalThis as any).chrome.idle.queryState(300))).toBe('active');
    if (network === 'testnet-10') await command(ui, 'account.create', { name: 'Second account', password });
    const site = await context.newPage(); await site.goto(harness.origin + route);
    await site.waitForFunction(() => typeof (window as any).kasten?.signIn === 'function');
    expect(await site.evaluate(() => (window as any).kasten.version)).toBe('1.2.0');
    expect(await site.evaluate(() => (window as any).kasten.getAccounts())).toEqual([]);
    expect(await status(site)).toBe(401);
    if (framework === 'vue' || framework === 'nuxt') await site.getByLabel('Network', { exact: true }).selectOption(network);
    await site.getByRole('button', { name: 'Connect wallet', exact: true }).first().click();
    const connection = await approval(context, () => site.getByRole('button', { name: /Kasten Browser wallet Installed/ }).click());
    if (await connection.getByRole('button', { name: 'Unlock', exact: true }).isVisible()) { await connection.getByPlaceholder('Password', { exact: true }).fill(password); await connection.getByRole('button', { name: 'Unlock', exact: true }).click(); }
    await connection.getByRole('button', { name: 'Connect', exact: true }).click();
    await expect(site.getByRole('heading', { name: 'Review session', exact: true })).toBeVisible();
    const [address] = await site.evaluate(() => (window as any).kasten.getAccounts());
    await command(ui, 'receive.new'); await command(ui, 'receive.new');
    await site.getByRole('button', { name: 'Continue to sign in' }).click();
    // Rejection remains signed out; retry creates a new approval and challenge.
    const rejected = await approval(context, () => site.getByRole('button', { name: 'Sign message', exact: true }).click());
    await rejected.getByRole('button', { name: 'Reject', exact: true }).click();
    await expect(site.getByRole('dialog').getByRole('alert')).toContainText('declined or cancelled');
    expect(await status(site)).toBe(401);
    await site.getByRole('button', { name: 'Try again', exact: true }).click();
    const signin = await approval(context, () => site.getByRole('button', { name: 'Sign message', exact: true }).click());
    await expect(signin.getByRole('heading', { name: 'Sign in to this website' })).toBeVisible();
    await expect(signin.getByText(address, { exact: true })).toBeVisible();
    const signInButton = signin.getByRole('button', { name: 'Sign in', exact: true });
    await expect(signInButton).toBeDisabled();
    const disabledBackground = await signInButton.evaluate(el => getComputedStyle(el).backgroundColor);
    if (framework === 'vue') {
      await mkdir('artifacts/kasten', { recursive: true });
      await signin.setViewportSize({ width: 376, height: 638 });
      await signin.screenshot({ animations: 'disabled', path: `artifacts/kasten/payments-${framework}-${network}-signin-disabled.png` });
    }
    await signin.getByLabel('Wallet password', { exact: true }).fill(password);
    await expect(signInButton).toBeEnabled();
    expect(await signInButton.evaluate(el => getComputedStyle(el).backgroundColor)).not.toBe(disabledBackground);
    await signInButton.click();
    await expectSignedIn(site); expect(await status(site)).toBe(200);
    await openAccount(site); await expect(site.getByRole('dialog')).toContainText('0 KAS');
    await site.getByRole('button', { name: 'Close', exact: true }).click();
    await site.reload(); await expectSignedIn(site); expect(await status(site)).toBe(200);
    expect(await site.evaluate(() => (window as any).kasten.getAccounts())).toEqual([address]);
    await openAccount(site); await expect(site.getByRole('dialog')).toContainText('0 KAS');
    if (framework === 'vue' && network === 'testnet-10') {
      await site.getByRole('button', { name: 'Close', exact: true }).click();
      await command(ui, 'preferences', { network: 'mainnet' });
      await expect(site.getByRole('button', { name: /^Account / })).toHaveCount(0);
      await expect.poll(() => status(site)).toBe(401);
      const state = await command(ui, 'preferences', { network });
      if (state.locked) await command(ui, 'unlock', { walletId: state.walletId, password });
      expect(await ui.evaluate(() => (globalThis as any).chrome.idle.queryState(300))).toBe('active');
      await site.getByRole('button', { name: 'Connect wallet', exact: true }).first().click();
      await site.getByRole('button', { name: /Kasten Browser wallet Installed/ }).click();
      await site.getByRole('button', { name: 'Continue to sign in' }).click();
      const reconnect = await approval(context, () => site.getByRole('button', { name: 'Sign message', exact: true }).click());
      await reconnect.getByLabel('Wallet password', { exact: true }).fill(password);
      await reconnect.getByRole('button', { name: 'Sign in', exact: true }).click();
      await expectSignedIn(site); expect(await status(site)).toBe(200);
      await openAccount(site);
    }
    // Mainnet covers login only: no Mainnet payment request or broadcast.
    if (network === 'testnet-10') {
      await site.getByRole('button', { name: 'Close', exact: true }).click();
      if (framework === 'vue' && process.env.KASTEN_REQUIRE_LIVE_NODE === '1') await expect.poll(async () => (await command(ui, 'snapshot')).connection, { timeout: 60_000 }).toMatchObject({ nodeState: 'connected', ledgerState: 'synced', accountState: 'monitoring' });
      expect(await site.evaluate(() => (window as any).kasten.capabilities.paymentOutcomes)).toBe(true);
      await site.getByLabel('Recipient', { exact: true }).fill(address);
      await site.getByLabel('Amount in KAS', { exact: true }).fill('0.00000001');
      await site.getByRole('button', { name: 'Review payment in wallet' }).click();
      await expect(site.getByRole('dialog')).toContainText('Fee calculated in Kasten');
      const payment = await approval(context, () => site.getByRole('button', { name: 'Continue in wallet' }).click());
      await expect(payment.getByText('Transaction request', { exact: true })).toBeVisible();
      await expect(payment.getByText(address, { exact: true })).toBeVisible();
      await expect(payment.getByText('Testnet 10', { exact: true })).toBeVisible();
      await expect(payment.getByRole('button', { name: 'Approve payment', exact: true })).toBeDisabled();
      await mkdir('artifacts/kasten', { recursive: true });
      await payment.setViewportSize({ width: 376, height: 638 });
      await payment.screenshot({ animations: 'disabled', path: `artifacts/kasten/payments-${framework}-approval.png` });
      await payment.getByRole('button', { name: 'Reject', exact: true }).click();
      await expect(site.getByRole('heading', { name: 'Request rejected', exact: true })).toBeVisible();
      expect(await status(site)).toBe(200);
      await site.getByRole('button', { name: 'Back to session', exact: true }).click();
    }
    await site.getByRole('dialog').getByRole('button', { name: 'Sign out', exact: true }).click();
    await expect.poll(() => status(site)).toBe(401);
    await expect.poll(() => site.evaluate(() => (window as any).kasten.getAccounts())).toEqual([]);
    await site.reload(); await expect(site.getByRole('button', { name: /^Account / })).toHaveCount(0);
    await mkdir('artifacts/kasten', { recursive: true });
    await writeFile(`artifacts/kasten/payments-${framework}-${network}.json`, JSON.stringify({ framework, network, address, extensionVersion: '0.3.0', providerVersion: '1.2.0', releaseSha256, distribution: 'exact unpublished Chrome candidate ZIP loaded unpacked in an isolated Chromium profile', browser: context.browser()?.version(), testedAt: new Date().toISOString(), fundedPayment: 'not run', checks: [...(network === 'testnet-10' ? ['real payment approval with account/network/recipient', 'unfunded wallet cannot approve', 'rejection leaves login session intact'] : []), 'HTTPS provider discovery', 'separate connection and login approvals', 'rejection leaves API 401', 'real SDK signature accepted by unchanged server verifier', 'protected API 200', 'mature bigint balance', 'rotated address grant retained', 'reload and balance restoration', 'logout and API 401', 'disconnect revokes site grant', ...(framework === 'vue' && network === 'testnet-10' ? ['network change revokes session; manual reconnection signs in again'] : [])] }, null, 2) + '\n');
  } finally { await context.close(); await harness.close(); await release.close(); await rm(profile, { recursive: true, force: true }); }
});
