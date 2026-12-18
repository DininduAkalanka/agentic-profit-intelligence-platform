import { expect, test, type Page } from '@playwright/test';

// Fails the test if the page reaches anything but this site, or a script error or blocked script appears.
function guard(page: Page) {
  const site = new URL(test.info().project.use.baseURL!).origin;
  const outside: string[] = [], errors: string[] = [], sent: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
  page.on('request', request => {
    const url = new URL(request.url());
    if (url.origin !== site) outside.push(url.origin);
    if (request.method() !== 'GET') sent.push(request.method() + ' ' + url.pathname);
  });
  return { outside, errors, sent };
}

for (const width of [360, 768, 1440]) {
  test(`website pages fit and stay on this site at ${width}px`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 900 });
    const seen = guard(page);
    for (const path of ['/', '/security', '/pilot', '/login', '/register']) {
      const response = await page.goto(path);
      expect(response?.status()).toBe(200);
      expect(response?.headers()['content-security-policy']).toMatch(/script-src [^;]*'nonce-/);
      await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    }
    expect(seen).toEqual({ outside: [], errors: [], sent: [] });
    // After the check: in WebKit, Playwright's screenshot adds its own style, which this site's CSP rightly refuses.
    await page.goto('/');
    await page.screenshot({ path: testInfo.outputPath('home.png'), fullPage: true });
  });
}

test('the home page explains the product and leads to the sample invoice', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('See every price rise on your supplier invoices.');
  await expect(page.getByRole('complementary', { name: 'Price alert in the example' })).toContainText('Price up 5.0%');
  await expect(page.getByRole('heading', { name: 'What it doesn’t do yet' })).toBeVisible();
  await page.getByRole('link', { name: 'Look at a sample invoice' }).click();
  await expect(page).toHaveURL(/\/demo$/);
  await expect(page.getByText('INV-001', { exact: true }).first()).toBeVisible();
});

test('the product tour switches parts by click and by arrow keys', async ({ page }) => {
  await page.goto('/');
  const tour = page.getByRole('tablist', { name: 'Parts of ProfitGuard' });
  await expect(page.getByRole('tabpanel')).toContainText('2.52');
  await tour.getByRole('tab', { name: 'Price alerts' }).click();
  await expect(page.getByRole('tabpanel')).toContainText('Acknowledged');
  await tour.getByRole('tab', { name: 'Price alerts' }).press('ArrowRight');
  await expect(tour.getByRole('tab', { name: 'Duplicate check' })).toBeFocused();
  await expect(tour.getByRole('tab', { name: 'Duplicate check' })).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByRole('tabpanel')).toContainText('This may repeat an approved invoice');
  await tour.getByRole('tab', { name: 'Duplicate check' }).press('End');
  await expect(page.getByRole('tabpanel')).toContainText('Waiting for review');
});

test('the small-screen menu opens from the keyboard', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 800 });
  await page.goto('/');
  await expect(page.getByRole('navigation', { name: 'Main', exact: true })).toBeHidden();
  await page.getByText('Menu', { exact: true }).focus();
  await page.keyboard.press('Enter');
  await page.getByRole('navigation', { name: 'Main, small screens' }).getByRole('link', { name: 'Security' }).click();
  await expect(page).toHaveURL(/\/security$/);
});

test('sign in explains each mistake, then sends nothing and clears the password', async ({ page }) => {
  const seen = guard(page);
  await page.goto('/login');
  const email = page.getByLabel('Email'), password = page.getByLabel('Password', { exact: true });
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByText('Enter your email address.')).toBeVisible();
  await expect(page.getByText('Enter your password.')).toBeVisible();
  await expect(email).toBeFocused();
  await expect(email).toHaveAttribute('aria-invalid', 'true');
  await expect(email).toHaveAttribute('autocomplete', 'username');
  await expect(password).toHaveAttribute('autocomplete', 'current-password');
  await email.fill('owner');
  await email.blur();
  await expect(page.getByText('Enter an email address like name@example.com.')).toBeVisible();
  await email.fill('owner@example.test');
  await password.fill('a long example phrase');
  await page.getByRole('button', { name: 'Show password' }).click();
  await expect(password).toHaveAttribute('type', 'text');
  await page.getByRole('button', { name: 'Hide password' }).click();
  await expect(password).toHaveAttribute('type', 'password');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('status')).toContainText('Nothing you entered was sent or saved.');
  await expect(page.getByRole('status')).toBeFocused();
  await expect(password).toHaveValue('');
  await expect(email).not.toHaveAttribute('aria-invalid');
  expect(seen).toEqual({ outside: [], errors: [], sent: [] });
});

test('creating an account asks for a long password and sends nothing', async ({ page }) => {
  const seen = guard(page);
  await page.goto('/register');
  await page.getByLabel('Business name').fill('Corner Café');
  await page.getByLabel('Your name').fill('Sam Example');
  await page.getByLabel('Work email').fill('sam@example.test');
  const password = page.getByLabel('Password', { exact: true });
  await expect(password).toHaveAttribute('autocomplete', 'new-password');
  await password.fill('too short');
  await page.getByRole('button', { name: 'Create account' }).click();
  await expect(page.getByText('Use at least 12 characters.')).toBeVisible();
  await expect(password).toBeFocused();
  await password.fill('a long example phrase');
  await page.getByRole('button', { name: 'Create account' }).click();
  await expect(page.getByRole('status')).toContainText('Your account wasn’t created.');
  await expect(password).toHaveValue('');
  expect(seen).toEqual({ outside: [], errors: [], sent: [] });
});

// Browsers ask for a tab icon on every page; without one, Chrome and Edge log a 404 error.
test('every page names a tab icon that loads from this site', async ({ page, request }) => {
  for (const path of ['/', '/security', '/pilot', '/login', '/register', '/demo', '/invoices']) {
    await page.goto(path);
    const link = page.locator('head link[rel="icon"]').first();
    await expect(link, path).toHaveAttribute('href', /^\/icon\.svg/);
    const icon = await request.get((await link.getAttribute('href'))!);
    expect(icon.status()).toBe(200);
    expect(icon.headers()['content-type']).toContain('image/svg+xml');
  }
});
