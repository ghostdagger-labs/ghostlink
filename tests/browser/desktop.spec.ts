import { expect, test, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import type { DesktopHarness } from '../../examples/vue/src/desktop-harness';

type FixtureWindow = Window & { desktopHarness: DesktopHarness };
const stats = (page: Page) => page.evaluate(() => (window as FixtureWindow).desktopHarness.stats());
const control = (page: Page, action: Exclude<keyof DesktopHarness, 'stats'>) =>
  page.evaluate(action => (window as FixtureWindow).desktopHarness[action](), action);
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
const resume = (page: Page) => page.evaluate(() => {
  window.dispatchEvent(new Event('focus'));
  window.dispatchEvent(new Event('online'));
});

async function openFixture(page: Page, mode: string, runtime: string, scenario = '') {
  const unexpected: string[] = [];
  page.on('pageerror', error => unexpected.push(error.message));
  page.on('console', message => {
    if (message.text().includes('private-test-value')) unexpected.push('Native error leaked to console');
  });
  await page.route('**/auth/ghostlink/**', route => {
    unexpected.push('Web auth request');
    return route.abort();
  });
  page.on('popup', () => unexpected.push('Renderer opened a browser window'));
  await page.goto('/desktop.html?mode=' + mode + '&runtime=' + runtime + scenario);
  await expect(page.getByTestId('state')).toBeVisible();
  return async () => {
    const result = await stats(page);
    expect(result.runtime).toBe(runtime);
    expect(result.calls.filter(call => call === 'unexpected' || call.startsWith('web:'))).toEqual([]);
    expect(JSON.stringify(result)).not.toContain('private-test-value');
    expect(unexpected).toEqual([]);
  };
}

for (const runtime of ['tauri', 'electron']) for (const mode of ['react', 'vue', 'vue-plugin']) {
  test(`${mode} on ${runtime}: desktop restore retry, explicit login, account checkout and offline sign-out`, async ({ page }) => {
    const verify = await openFixture(page, mode, runtime, '&fail');
    const state = page.getByTestId('state');
    const dialog = page.getByRole('dialog');
    const connect = button(page, 'Connect wallet');
    await expect(state).toHaveText('restoring|unauthenticated||false');
    await expect(button(page, 'Review account order')).toBeDisabled();
    await control(page, 'failCheck');
    await expect(state).toHaveText('error|unauthenticated||false');
    await connect.press('Enter');
    await expect(dialog).toHaveAccessibleName('Check your session');
    await expect(dialog.getByRole('alert')).toBeVisible();
    await expect(page.locator('body')).not.toContainText('private-test-value');
    expect(JSON.stringify(await stats(page))).not.toContain('private-test-value');
    await button(page, 'Retry').click();
    await expect(dialog).toHaveAccessibleName('Sign in with Kaspa');
    expect((await stats(page)).calls).toEqual(['capabilities', 'session', 'session']);
    await button(page, 'Continue in browser').press('Enter');
    await expect(dialog).toHaveAccessibleName('Open the sign-in link');
    await button(page, 'Copy sign-in link').click();
    await expect(dialog.getByRole('status').filter({ hasText: 'Link copied.' })).toBeVisible();
    await control(page, 'approve');
    await expect(dialog).not.toBeVisible();
    await expect(state).toHaveText('ready|authenticated||false');
    expect(await stats(page)).toMatchObject({ completions: 1, calls: ['capabilities', 'session', 'session', 'login', 'copy'] });
    await button(page, 'Review account order').click();
    await expect(state).toHaveText('ready|authenticated|pending|false');
    expect((await stats(page)).calls.at(-1)).toBe('account:order-1');

    // Remounting must restore the borrowed client without revoking it or firing a fresh completion.
    await control(page, 'unmount');
    const stopped = await stats(page);
    await resume(page);
    expect(await stats(page)).toEqual(stopped);
    await control(page, 'mount');
    await expect(state).toHaveText('ready|authenticated||false');
    expect(await stats(page)).toMatchObject({ completions: 1, calls: [...stopped.calls, 'capabilities', 'session'] });
    await page.getByRole('button', { name: /^Account kaspatest:/ }).click();
    await expect(dialog).toHaveAccessibleName('Kaspa account');
    await button(page, 'Sign out').click();
    await expect(state).toHaveText('error|unauthenticated||true');
    await expect(dialog.getByRole('alert')).toBeVisible();
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await expect(state).toHaveText('ready|unauthenticated||false');
    expect((await stats(page)).calls.slice(-2)).toEqual(['logout', 'session']);
    await verify();
  });

  test(`${mode} on ${runtime}: narrow desktop dialog supports keyboard cancellation and releases pending login`, async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 568 });
    const verify = await openFixture(page, mode, runtime);
    const dialog = page.getByRole('dialog');
    const connect = button(page, 'Connect wallet');
    const start = button(page, 'Continue in browser');
    await connect.press('Enter');
    await start.press('Enter');
    await expect(dialog).toHaveAccessibleName('Open the sign-in link');
    await expect(dialog).toContainText('Link expires in');
    await expect(button(page, 'Copy sign-in link')).toBeVisible();
    // Measure the rendered colors after the dialog's opacity animation has finished.
    await dialog.evaluate(el => Promise.all(el.getAnimations().map(animation => animation.finished)));
    expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    expect((await new AxeBuilder({ page }).include('dialog').analyze()).violations).toEqual([]);
    await button(page, 'Close').press('Shift+Tab');
    await expect(button(page, 'Cancel')).toBeFocused();
    await page.keyboard.press('Enter');
    await button(page, 'Retry').click();
    await start.click();
    await expect(button(page, 'Cancel')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(dialog).not.toBeVisible();
    await expect(connect).toBeFocused();
    expect((await stats(page)).calls.filter(call => call === 'cancel')).toHaveLength(2);

    await connect.click();
    await button(page, 'Retry').click();
    await start.click();
    await expect(button(page, 'Cancel')).toBeVisible();
    await control(page, 'unmount');
    await expect(dialog).not.toBeVisible();
    await expect.poll(async () => (await stats(page)).calls.filter(call => call === 'cancel')).toHaveLength(3);
    expect(await stats(page)).toMatchObject({ completions: 0, snapshot: { initialization: 'idle', waiting: null, session: null } });
    await verify();
  });

  test(`${mode} on ${runtime}: retry a failed guest host check without restoring an account`, async ({ page }) => {
    const verify = await openFixture(page, mode, runtime, '&guest&offline');
    const dialog = page.getByRole('dialog');
    const connect = button(page, 'Connect wallet');
    await connect.click();
    await expect(dialog).toHaveAccessibleName('Check the desktop connection');
    await expect(dialog.getByRole('alert')).not.toContainText('private-test-value');
    await page.keyboard.press('Escape');
    await connect.click();
    await button(page, 'Retry').click();
    await expect(button(page, 'Check session')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(button(page, 'Review guest order')).toBeEnabled();
    expect((await stats(page)).calls).toEqual(['capabilities', 'capabilities']);
    await verify();
  });

  test(`${mode} on ${runtime}: guest checkout keeps the keyring closed until account access is requested`, async ({ page }) => {
    const verify = await openFixture(page, mode, runtime, '&guest');
    const review = button(page, 'Review guest order');
    await expect(review).toBeEnabled();
    expect((await stats(page)).calls).toEqual(['capabilities']);
    await review.click();
    await expect(page.getByTestId('state')).toHaveText('idle|unauthenticated|pending|false');
    await resume(page);
    await button(page, 'Connect wallet').click();
    await expect(button(page, 'Check session')).toBeVisible();
    expect((await stats(page)).calls).toEqual(['capabilities', 'guest:guest-1']);
    await button(page, 'Check session').click();
    await expect(button(page, 'Continue in browser')).toBeVisible();
    expect((await stats(page)).calls).toEqual(['capabilities', 'guest:guest-1', 'session']);
    await verify();
  });
}
