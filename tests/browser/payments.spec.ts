import { expect, test } from '@playwright/test';
import { injectWallet, login } from './helpers';
import { keyAccount } from '../fixtures/keys';
const ids = ['ab'.repeat(32), 'cd'.repeat(32)];
for (const route of ['/', '/react.html']) {
  for (const outcome of ['submitted', 'rejected', 'unknown'] as const) test(`Kasten payment ${outcome}: ${route}`, async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await injectWallet(page, 'kasten');
    await page.addInitScript(({ ids, outcome }) => {
      const w = window as any;
      Object.assign(w.kasten, { version: '1.2.0', capabilities: { paymentOutcomes: true }, sendKaspa: async (request: unknown) => { w.__walletCalls.push('sendKaspa'); w.__payment = request; if (outcome === 'rejected') throw { code: 4001 }; if (outcome === 'unknown') throw { code: -32010 }; return ids; } });
    }, { ids, outcome });
    await login(page, 'Kasten', route);
    const recipient = keyAccount('2'.padStart(64, '0'), 'testnet-10').address;
    await page.getByLabel('Recipient', { exact: true }).fill(recipient);
    await page.getByLabel('Amount in KAS', { exact: true }).fill('0.00000001');
    await page.getByRole('button', { name: 'Review payment in wallet' }).click();
    await expect(page.getByRole('dialog')).toContainText('Fee calculated in Kasten');
    expect(await page.evaluate(() => (window as any).__walletCalls)).not.toContain('sendKaspa');
    await page.getByRole('button', { name: 'Continue in wallet' }).click();
    if (outcome === 'submitted') {
      const receipt = page.getByRole('region', { name: 'Payment receipt' });
      for (const id of ids) await expect(receipt).toContainText(id);
      await expect(receipt).toContainText('Submission does not mean confirmation');
      expect(await page.getByRole('dialog').evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    } else {
      await expect(page.getByRole('heading', { name: outcome === 'unknown' ? 'Payment status unknown' : 'Request rejected', exact: true }).last()).toBeVisible();
      // A real extension window returns focus after rejection/uncertainty.
      // Session restoration must not dismiss the payment outcome.
      const restored = page.waitForResponse(response => response.url().endsWith('/auth/ghostlink/session'));
      await page.evaluate(() => window.dispatchEvent(new Event('focus')));
      await restored;
      await expect(page.getByRole('heading', { name: outcome === 'unknown' ? 'Payment status unknown' : 'Request rejected', exact: true }).last()).toBeVisible();
      if (outcome === 'unknown') await expect(page.getByRole('alert')).toContainText('Check your wallet Activity');
      await page.getByRole('button', { name: 'Back to session' }).click();
    }
    expect(await page.evaluate(() => (window as any).__payment)).toEqual({ address: recipient, amountSompi: '1', network: 'testnet-10' });
    expect((await page.evaluate(() => (window as any).__walletCalls)).filter((x: string) => x === 'sendKaspa')).toHaveLength(1);
    expect((await page.request.get('/api/private')).status()).toBe(200);
  });
  test(`older Kasten keeps login but disables payment: ${route}`, async ({ page }) => {
    await injectWallet(page, 'kasten'); await login(page, 'Kasten', route);
    await expect(page.getByRole('button', { name: 'Review payment in wallet' })).toBeDisabled();
  });
}
