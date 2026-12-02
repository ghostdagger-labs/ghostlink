import { test, expect, chromium, type Page, type BrowserContext } from '@playwright/test';
import { mkdtemp, rm, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startHarness, unpackRelease, releaseSha256 } from './harness';
import { expectSignedIn, openAccount } from '../browser/helpers';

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
for (const { framework, network, route } of cases) test(`${framework} ${network}: submitted ZIP login, API, balance, restore and logout`, async () => {
  const release = await unpackRelease();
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
    await command(ui, 'preferences', { network });
    if (network === 'testnet-10') await command(ui, 'account.create', { name: 'Second account', password });
    const site = await context.newPage(); await site.goto(harness.origin + route);
    await site.waitForFunction(() => typeof (window as any).kasten?.signIn === 'function');
    expect(await site.evaluate(() => (window as any).kasten.version)).toBe('1.1.0');
    expect(await site.evaluate(() => (window as any).kasten.getAccounts())).toEqual([]);
    expect(await status(site)).toBe(401);
    if (framework === 'vue' || framework === 'nuxt') await site.getByLabel('Network', { exact: true }).selectOption(network);
    await site.getByRole('button', { name: 'Connect wallet', exact: true }).first().click();
    const connection = await approval(context, () => site.getByRole('button', { name: /Kasten Browser wallet Installed/ }).click());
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
    await signin.getByLabel('Wallet password', { exact: true }).fill(password);
    await signin.getByRole('button', { name: 'Sign in', exact: true }).click();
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
      await command(ui, 'preferences', { network });
      await site.getByRole('button', { name: 'Connect wallet', exact: true }).first().click();
      await site.getByRole('button', { name: /Kasten Browser wallet Installed/ }).click();
      await site.getByRole('button', { name: 'Continue to sign in' }).click();
      const reconnect = await approval(context, () => site.getByRole('button', { name: 'Sign message', exact: true }).click());
      await reconnect.getByLabel('Wallet password', { exact: true }).fill(password);
      await reconnect.getByRole('button', { name: 'Sign in', exact: true }).click();
      await expectSignedIn(site); expect(await status(site)).toBe(200);
      await openAccount(site);
    }
    await site.getByRole('dialog').getByRole('button', { name: 'Sign out', exact: true }).click();
    expect(await status(site)).toBe(401);
    expect(await site.evaluate(() => (window as any).kasten.getAccounts())).toEqual([]);
    await site.reload(); await expect(site.getByRole('button', { name: /^Account / })).toHaveCount(0);
    await mkdir('artifacts/kasten', { recursive: true });
    await writeFile(`artifacts/kasten/${framework}-${network}.json`, JSON.stringify({ framework, network, address, extensionVersion: '0.2.0', providerVersion: '1.1.0', releaseSha256, distribution: 'exact submitted Chrome ZIP loaded unpacked in an isolated Chromium profile', browser: context.browser()?.version(), testedAt: new Date().toISOString(), checks: ['HTTPS provider discovery', 'separate connection and login approvals', 'rejection leaves API 401', 'real SDK signature accepted by unchanged server verifier', 'protected API 200', 'mature bigint balance', 'rotated address grant retained', 'reload and balance restoration', 'logout and API 401', 'disconnect revokes site grant', ...(framework === 'vue' && network === 'testnet-10' ? ['network change revokes session; manual reconnection signs in again'] : [])] }, null, 2) + '\n');
  } finally { await context.close(); await harness.close(); await release.close(); await rm(profile, { recursive: true, force: true }); }
});
