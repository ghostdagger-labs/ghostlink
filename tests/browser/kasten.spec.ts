import { expect, test } from '@playwright/test';
import { expectSignedIn, injectWallet, login, openAccount } from './helpers';

for (const route of ['/', '/react.html']) {
  test(`Kasten native login, balance, restoration and logout: ${route}`, async ({ page }) => {
    await injectWallet(page, 'kasten'); await login(page, 'Kasten', route);
    expect((await page.request.get('/api/private')).status()).toBe(200);
    expect(await page.evaluate(() => (window as any).__walletCalls)).toEqual(['requestAccounts', 'signIn']);
    await openAccount(page); await expect(page.getByRole('dialog')).toContainText('1.23456789 KAS');
    await page.getByRole('button', { name: 'Close', exact: true }).click();
    await page.evaluate(async () => { const w = window as any; w.__emitWallet('accountsChanged', await w.kasten.getAccounts()); w.__emitWallet('networkChanged', 'testnet-10'); });
    await expectSignedIn(page); expect((await page.request.get('/api/private')).status()).toBe(200);
    await page.reload(); await expectSignedIn(page);
    expect(await page.evaluate(() => (window as any).__walletCalls)).toEqual([]);
    await openAccount(page); await expect(page.getByRole('dialog')).toContainText('1.23456789 KAS');
    await page.getByRole('dialog').getByRole('button', { name: 'Sign out', exact: true }).click();
    expect((await page.request.get('/api/private')).status()).toBe(401);
  });
  test(`Kasten manual network selection and reconnection: ${route}`, async ({ page }) => {
    await injectWallet(page, 'kasten');
    await page.addInitScript(() => { (window as any).kasten.getNetwork = async () => 'mainnet'; });
    await page.goto(route);
    if (route === '/') await page.getByLabel('Network', { exact: true }).selectOption('testnet-10');
    await page.getByRole('button', { name: 'Connect wallet', exact: true }).first().click();
    await page.getByRole('button', { name: /Kasten Browser/ }).click();
    await expect(page.getByRole('alert')).toContainText('Select Testnet 10 in Kasten');
    await expect(page.getByRole('button', { name: 'Switch to testnet-10' })).toHaveCount(0);
    await page.evaluate(() => { (window as any).kasten.getNetwork = async () => 'testnet-10'; });
    await page.getByRole('button', { name: 'Reconnect wallet' }).click();
    await expect(page.getByRole('heading', { name: 'Review session' })).toBeVisible();
    expect(await page.evaluate(() => (window as any).__walletCalls)).toEqual(['requestAccounts', 'requestAccounts']);
  });
  test(`Kasten update guidance and responsive chooser: ${route}`, async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await injectWallet(page, 'kasten');
    await page.addInitScript(() => { delete (window as any).kasten.signIn; (window as any).kasten.version = '1.0.0'; });
    await page.goto(route);
    if (route === '/') await page.getByLabel('Network', { exact: true }).selectOption('testnet-10');
    await page.getByRole('button', { name: 'Connect wallet', exact: true }).first().click();
    await page.getByRole('button', { name: /Kasten Browser wallet Update/ }).click();
    await expect(page.getByRole('alert')).toContainText('Update Kasten to version 0.2.0');
    await expect(page.getByRole('link', { name: 'Update Kasten' })).toHaveAttribute('href', /lahpnjkpkmpnoiamcciajffkgpjgjfoi/);
    expect(await page.evaluate(() => (window as any).__walletCalls)).toEqual([]);
    const box = await page.getByRole('dialog').boundingBox(); expect(box!.width).toBeLessThanOrEqual(390);
    expect(await page.getByRole('dialog').evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  });
}

test('Kasten delayed initialization refreshes the chooser without permission prompts', async ({ page }) => {
  await injectWallet(page, 'kasten');
  await page.addInitScript(() => { (window as any).__delayedKasten = (window as any).kasten; delete (window as any).kasten; });
  await page.goto('/react.html'); await page.getByRole('button', { name: 'Connect wallet', exact: true }).first().click();
  await expect(page.getByRole('button', { name: /Kasten Browser wallet Install$/ })).toBeVisible();
  await page.evaluate(() => { (window as any).kasten = (window as any).__delayedKasten; window.dispatchEvent(new Event('kasten#initialized')); });
  await expect(page.getByRole('button', { name: /Kasten Browser wallet Installed/ })).toBeVisible();
  expect(await page.evaluate(() => (window as any).__walletCalls)).toEqual([]);
});

test('Kasten Testnet 11 never opens the connection prompt', async ({ page }) => {
  await injectWallet(page, 'kasten'); await page.goto('/');
  await page.getByRole('button', { name: 'Connect wallet', exact: true }).first().click();
  await page.getByRole('button', { name: /Kasten Browser/ }).click();
  await expect(page.getByRole('alert')).toContainText('Kasten supports Mainnet and Testnet 10');
  expect(await page.evaluate(() => (window as any).__walletCalls)).toEqual([]);
});

for (const outcome of ['reject', 'context', 'cancel'] as const) test(`Kasten ${outcome} never establishes a late session`, async ({ page }) => {
  await injectWallet(page, 'kasten', outcome === 'reject' ? 'reject' : 'defer'); await page.goto('/react.html');
  await page.getByRole('button', { name: 'Connect wallet', exact: true }).first().click();
  await page.getByRole('button', { name: /Kasten Browser/ }).click();
  await page.getByRole('button', { name: 'Continue to sign in' }).click();
  await page.getByRole('button', { name: 'Sign message', exact: true }).click();
  if (outcome === 'reject') await expect(page.getByRole('alert')).toContainText('declined or cancelled');
  else {
    await expect.poll(() => page.evaluate(() => typeof (window as any).__finishSign)).toBe('function');
    if (outcome === 'context') await page.evaluate(() => (window as any).__emitWallet('accountsChanged', []));
    else await page.keyboard.press('Escape');
    await page.evaluate(() => (window as any).__finishSign());
  }
  await expect(page.getByRole('button', { name: /^Account / })).toHaveCount(0);
  expect((await page.request.get('/api/private')).status()).toBe(401);
  expect(await page.evaluate(() => (window as any).__walletCalls)).toEqual(['requestAccounts', 'signIn']);
});
