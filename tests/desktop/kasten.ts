import { randomBytes } from 'node:crypto';
import { chromium, expect } from '@playwright/test';
import { unpackRelease } from '../kasten/harness.js';

/** Exercise the reviewed ZIP with a fresh empty wallet in an isolated browser.
 * Keep setup data inside the extension page. No traces, screenshots or payments. */
export async function kastenFixture(profile: string, spki: string) {
  const release = await unpackRelease({
    version: '0.3.0', sha256: '311d6ab84ad1cfd304400cf00b2e176d2742cb4709802a6170f2cb88efa3b7ec',
  });
  const context = await chromium.launchPersistentContext(profile, {
    channel: 'chromium', headless: true, args: [
      '--disable-extensions-except=' + release.directory, '--load-extension=' + release.directory,
      '--ignore-certificate-errors-spki-list=' + spki,
    ],
  }).catch(async error => { await release.close(); throw error; });
  async function close() {
    await context.close();
    await release.close();
  }
  try {
    context.setDefaultTimeout(12_000);
    const worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker');
    const ui = await context.newPage();
    const password = randomBytes(24).toString('hex');
    await ui.goto('chrome-extension://' + new URL(worker.url()).host + '/popup.html');
    await expect(ui.getByRole('button', { name: 'Create a wallet', exact: true })).toBeVisible();
    // Use the same internal setup commands as the existing ZIP acceptance harness.
    await ui.evaluate(async password => {
      for (const command of ['draft.patch', 'setup.begin', 'setup.finish', 'preferences']) {
        const params = command === 'draft.patch' ? { nickname: 'Desktop test', password, confirmation: password }
          : command === 'preferences' ? { network: 'testnet-10' } : {};
        const result = await (window as any).chrome.runtime.sendMessage({ channel: 'kasten.ui', command: 'wallet', params: { command, params } });
        if (!result.ok) {
          const idle = await (window as any).chrome.idle.queryState(300);
          throw new Error('Disposable wallet failed during ' + command + '. Browser idle state is ' + idle + '.');
        }
        if (command === 'setup.begin') {
          const picks: Record<number, string> = {};
          for (const index of result.value.verifyIndexes) picks[index] = result.value.mnemonic.split(' ')[index];
          const patch = await (window as any).chrome.runtime.sendMessage({ channel: 'kasten.ui', command: 'wallet',
            params: { command: 'draft.patch', params: { revealed: true, acknowledged: true, picks } } });
          if (!patch.ok) throw new Error('Disposable setup failed.');
        }
      }
    }, password);
    const page = await context.newPage();
    async function prompt(button: string) {
      const popup = context.waitForEvent('page', p => p.url().includes('approval.html'));
      await page.getByRole('button', { name: button, exact: true }).click();
      const approval = await popup;
      await approval.waitForLoadState();
      return approval;
    }
    async function signIn() {
      await page.waitForFunction(() => (window as any).kasten?.version === '1.2.0');
      const connect = await prompt('Kasten');
      const unlock = connect.getByRole('button', { name: 'Unlock', exact: true });
      const approve = connect.getByRole('button', { name: 'Connect', exact: true });
      await expect(unlock.or(approve).first()).toBeVisible();
      if (await unlock.isVisible()) {
        await connect.getByPlaceholder('Password', { exact: true }).fill(password);
        await unlock.click();
      }
      await approve.click().catch(async error => {
        const idle = await ui.evaluate(() => (window as any).chrome.idle.queryState(300));
        throw new Error('Kasten failed to connect. Browser idle state is ' + idle + '.', { cause: error });
      });
      await expect(page.locator('#address')).toHaveText(/^kaspatest:/);
      const address = await page.locator('#address').innerText();
      const signin = await prompt('Sign in with wallet');
      await expect(signin.getByRole('heading', { name: 'Sign in to this website' })).toBeVisible();
      await expect(signin.getByText(address, { exact: true })).toBeVisible();
      await signin.getByLabel('Wallet password', { exact: true }).fill(password);
      await signin.getByRole('button', { name: 'Sign in', exact: true }).click();
      await expect(page.getByRole('button', { name: 'Approve sign-in', exact: true })).toBeVisible();
      await expect(page.locator('#address')).toHaveText(address);
      return address;
    }
    return { page, signIn, close };
  } catch (error) {
    await close();
    throw error;
  }
}
