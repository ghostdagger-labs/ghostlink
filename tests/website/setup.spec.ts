import { test, expect } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { desktopRevision, releaseVersion } from '../../website/app/data/release';

test('guided setup uses exact web installs, usable examples and no wallet calls', async ({ page, context }) => {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => {
    if (request.url().includes('/auth/ghostlink')) errors.push('Unexpected authentication request');
  });
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.goto('/');
  await page.getByRole('link', { name: 'Open guided setup' }).click();
  await expect(page).toHaveURL(/\/setup$/);
  const code = page.locator('pre');
  const login = page.getByRole('checkbox', { name: /Wallet sign-in/ });
  await expect(login).toBeChecked();
  await expect(login).toBeDisabled();
  await expect(page.getByRole('checkbox', { name: 'Guest checkout' })).toBeDisabled();
  await expect(page.getByRole('checkbox', { name: /Blockchain verification/ })).toBeDisabled();
  for (const [framework, binding, snippet] of [
    ['Vue', 'vue', 'GhostlinkProvider'], ['React', 'react', 'useState'],
    ['Nuxt', 'vue', 'useRuntimeConfig'], ['TypeScript', '', 'prepareAuthentication'],
  ]) {
    await page.getByRole('radio', { name: framework, exact: true }).check();
    await page.getByRole('button', { name: 'Install', exact: true }).click();
    await expect(code).toContainText('npm install --save-exact @ghostdagger/ghostlink-core@' + releaseVersion);
    await expect(code).toContainText('@ghostdagger/ghostlink-server@' + releaseVersion);
    if (binding) await expect(code).toContainText('@ghostdagger/ghostlink-' + binding + '@' + releaseVersion);
    else await expect(code).not.toContainText(/ghostlink-(vue|react)/);
    await expect(code).not.toContainText(/desktop|electron|nuxt/i);
    await page.getByRole('button', { name: 'Client', exact: true }).click();
    await expect(code).toContainText(snippet);
    await expect(code).not.toContainText('ghostlink-server');
  }
  await page.getByRole('checkbox', { name: 'Account payments' }).check();
  await expect(page.locator('#guide')).toContainText('client.sendPayment');
  await page.getByRole('button', { name: 'Copy code' }).click();
  await expect(page.getByRole('status')).toHaveText('Code copied.');
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(await code.textContent());
  await page.getByRole('button', { name: 'Copy guide' }).click();
  await expect(page.getByRole('status')).toHaveText('All three steps copied.');
  const guide = await page.evaluate(() => navigator.clipboard.readText());
  for (const part of ['--save-exact', 'createGhostlink(', 'createGhostlinkServer(', 'client.sendPayment']) expect(guide).toContain(part);
  expect(errors).toEqual([]);
});

test('desktop choices separate host, framework, login, consent and verification', async ({ page }) => {
  await page.goto('/docs/installation');
  await expect(page.getByRole('link', { name: 'guided setup' })).toHaveAttribute('href', '/setup');
  await page.goto('/docs/desktop');
  await page.getByRole('link', { name: 'guided setup' }).click();
  const guide = page.locator('#guide');
  const code = guide.locator('pre');
  const radio = (name: string) => page.getByRole('radio', { name, exact: true });
  const tab = (name: string) => page.getByRole('button', { name, exact: true });
  const login = page.getByRole('checkbox', { name: /Wallet sign-in/ });
  const account = page.getByRole('checkbox', { name: 'Account payments' });
  const guest = page.getByRole('checkbox', { name: 'Guest checkout' });
  const verify = page.getByRole('checkbox', { name: /Blockchain verification/ });
  await expect(radio('Tauri')).toBeChecked();
  await expect(radio('Nuxt')).toHaveCount(0);
  await expect(guide).toContainText('Source preview');
  await expect(code).toContainText('git checkout --detach ' + desktopRevision);
  await expect(code).toContainText('tauri-plugin-ghostlink');
  await expect(verify).toBeDisabled();
  await guest.check();
  await expect(verify).toBeChecked();
  await login.uncheck();
  await expect(guide).toContainText('ghostlink:guest-payments');
  await expect(guide).toContainText('ghostlink:allow-desktop-capabilities');
  await expect(guide).not.toContainText('ghostlink:sign-in');
  await tab('Client').click();
  await expect(code).toContainText('plugin: true');
  await expect(code).toContainText('restoreOnAttach: false');
  await expect(code).not.toContainText('GhostlinkConnectButton');
  await tab('Backend').click();
  await expect(code).toContainText('resolveGuestOrder');
  await expect(code).not.toContainText('resolveOrder:');
  await expect(guide).toContainText('getDesktopGuestPaymentEntitlement');
  await account.check();
  await expect(login).toBeChecked();
  await expect(login).toBeDisabled();
  await expect(code).toContainText('resolveOrder:');
  await expect(guide).toContainText('getDesktopPaymentEntitlement');
  await verify.uncheck();
  await expect(code).not.toContainText('createKaspaRestSource');
  await expect(guide).toContainText('Approval only');
  await verify.check();
  await radio('React').check();
  await radio('Electron').check();
  await tab('Install').click();
  await expect(code).toContainText('@ghostdagger/ghostlink-react build');
  await expect(code).toContainText('npm --prefix examples/electron ci');
  await expect(code).not.toContainText(/\bnpm install|cargo add|tauri-plugin/);
  await tab('Client').click();
  await expect(code).toContainText('createElectronClient');
  await expect(code).not.toContainText(/electron\/(main|preload)/);
  await radio('Native Rust').check();
  await expect(page.getByRole('group', { name: 'Framework', exact: true })).toHaveCount(0);
  await expect(code).toContainText('client.start_guest_payment');
  await expect(code).toContainText('client.start_payment');
  await tab('Install').click();
  await expect(code).not.toContainText(/ghostlink-(react|vue)|\bnpm install |cargo add/);
  await expect(code).toContainText('crates/ghostlink-desktop');
  await radio('Web').check();
  await expect(guest).not.toBeChecked();
  await expect(verify).not.toBeChecked();
  await expect(guide).not.toContainText('Source preview');
});

for (const [width, theme] of [[360, 'light'], [1280, 'dark']] as const) {
  test('guided setup layout, keyboard and accessibility ' + width, async ({ page }) => {
    await page.setViewportSize({ width, height: 960 });
    await page.goto('/setup?platform=invalid');
    const web = page.getByRole('radio', { name: 'Web', exact: true });
    await expect(web).toBeEnabled();
    await expect(web).toBeChecked();
    if (theme === 'light') await page.getByRole('button', { name: 'Use light theme' }).click();
    await page.evaluate(() => document.fonts.ready);
    for (const platform of ['web', 'tauri']) {
      await page.evaluate(() => window.scrollTo(0, 0));
      await page.mouse.move(0, 0);
      await page.screenshot({ path: 'artifacts/website/setup-' + platform + '-' + width + '.png', fullPage: true });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
      if (platform === 'web') {
        await web.press('ArrowRight');
        await expect(page.getByRole('radio', { name: 'Tauri' })).toBeChecked();
        await page.getByRole('checkbox', { name: 'Guest checkout' }).press('Space');
        await page.getByRole('button', { name: 'Backend', exact: true }).press('Enter');
        await expect(page.locator('pre')).toContainText('createKaspaRestSource');
      }
    }
  });
}
