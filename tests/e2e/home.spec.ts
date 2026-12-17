import { expect, test } from '@playwright/test';

for (const width of [360, 768, 1440]) {
  test(`synthetic invoice review at ${width}px`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 900 });
    const unexpectedRequests: string[] = [];
    await page.route('**/*', async route => {
      const origin = new URL(route.request().url()).origin;
      if (origin !== new URL(testInfo.project.use.baseURL ?? 'http://127.0.0.1:3000').origin) {
        unexpectedRequests.push(origin);
        await route.abort();
      } else {
        await route.continue();
      }
    });
    const pageErrors: string[] = [];
    page.on('pageerror', error => pageErrors.push(error.message));
    page.on('console', message => {
      if (message.type() === 'error' && /content.security.policy/i.test(message.text())) {
        pageErrors.push(message.text());
      }
    });
    const response = await page.goto('/demo');
    expect(response?.headers()['content-security-policy']).toMatch(/script-src [^;]*'nonce-/);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Invoice review');
    await expect(page.getByText('Synthetic demo', { exact: true })).toBeVisible();
    await expect(page.getByText('INV-001', { exact: true }).first()).toBeVisible();
    await expect(page.getByText('Unknown', { exact: true })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    await page.keyboard.press('Tab');
    await expect(page.getByRole('link', { name: 'Skip to invoice review' })).toBeFocused();
    await page.keyboard.press('Enter');
    const details = page.locator('summary');
    await page.keyboard.press('Tab');
    await expect(details).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.getByText('The source has no due date.')).toBeVisible();
    expect(unexpectedRequests).toEqual([]);
    expect(pageErrors).toEqual([]);
    await page.screenshot({ path: testInfo.outputPath('invoice-review.png'), fullPage: true });
  });
}
