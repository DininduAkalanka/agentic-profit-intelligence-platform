import { expect, test, type Page } from '@playwright/test';
import { pdf } from '../fixtures/source-files';

// Runs only against a local stack started for checking (see playwright.browsers.config.ts), with a synthetic
// session token from `pnpm db:local:init`. Each run creates its own workspace, so runs never share data.
const token = process.env.BROWSER_CHECK_TOKEN;
const sitePages = ['/', '/security', '/pilot', '/login', '/register', '/demo'];

function watch(page: Page) {
  const origin = new URL(test.info().project.use.baseURL!).origin;
  const problems: string[] = [];
  page.on('pageerror', error => problems.push('script error: ' + error.message));
  page.on('console', message => { if (message.type() === 'error') problems.push('console: ' + message.text()); });
  page.on('request', request => { if (new URL(request.url()).origin !== origin) problems.push('left the site: ' + request.url()); });
  page.on('response', response => { if (response.status() >= 400) problems.push(response.status() + ' ' + new URL(response.url()).pathname); });
  return problems;
}

test('every link on the website leads to a page that loads', async ({ page }) => {
  const problems = watch(page);
  const links = new Set<string>();
  for (const path of sitePages) {
    const response = await page.goto(path);
    expect(response?.status(), path).toBe(200);
    for (const href of await page.locator('a[href]').evaluateAll(as => as.map(a => (a as HTMLAnchorElement).href))) links.add(href);
  }
  const origin = new URL(page.url()).origin;
  for (const link of links) {
    const url = new URL(link);
    expect(url.origin, link).toBe(origin);
    const response = await page.request.get(url.pathname + url.search);
    expect(response.status(), url.pathname).toBe(200);
    if (url.hash.length > 1) {
      await page.goto(url.pathname + url.hash);
      await expect(page.locator(url.hash), link).toHaveCount(1);
    }
  }
  expect(links.size).toBeGreaterThan(5);
  expect(problems).toEqual([]);
});

test('website pages fit this screen with no errors', async ({ page }, testInfo) => {
  const problems = watch(page);
  const width = page.viewportSize()!.width;
  for (const path of sitePages) {
    await page.goto(path);
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth), path).toBeLessThanOrEqual(width);
  }
  expect(problems).toEqual([]);
  // Screenshots come after the check: in WebKit, Playwright's screenshot adds a style that the CSP refuses.
  for (const path of sitePages) {
    await page.goto(path);
    await page.screenshot({ path: testInfo.outputPath(path.slice(1) || 'home') + '.png', fullPage: true });
  }
});

test('an invoice typed in, approved and uploaded against the real API and scanner', async ({ page }, testInfo) => {
  test.skip(!token, 'Set BROWSER_CHECK_TOKEN to a synthetic owner token from pnpm db:local:init');
  test.setTimeout(180_000);
  const problems = watch(page);
  const suffix = testInfo.project.name + ' ' + Date.now();
  // The screen offers "Create workspace" only to an account with none, so later runs create theirs the same way
  // the form does, through the API, and then choose it.
  const auth = { authorization: 'Bearer ' + token };
  const created = await page.request.post('/api/v1/tenants', { headers: auth,
    data: { name: 'Browser check ' + suffix, timezone: 'UTC', currency: 'USD' } });
  expect(created.status()).toBe(201);
  const tenantId = (await created.json() as { id: string }).id;
  await page.goto('/invoices');
  await page.getByLabel('Synthetic session token').evaluate((input: HTMLInputElement, value) => { input.value = value; }, token!);
  await page.getByRole('button', { name: 'Connect', exact: true }).click();
  const workspace = page.getByRole('region', { name: 'Workspace session' });
  const choice = workspace.getByRole('combobox', { name: 'Workspace', exact: true });
  await expect(choice).toBeVisible();
  while (await choice.locator(`option[value="${tenantId}"]`).count() === 0) {
    await workspace.getByRole('button', { name: 'More workspaces' }).click();
  }
  await choice.selectOption(tenantId);
  await expect(choice.locator('option:checked')).toHaveText('Browser check ' + suffix + ' (owner)');

  await page.getByText('Suppliers and products', { exact: true }).click();
  await page.getByLabel('Supplier name').fill('Synthetic supplier ' + suffix);
  await page.getByRole('button', { name: 'Add supplier' }).click();
  await expect(page.getByRole('status')).toHaveText('Supplier added.');
  await page.getByLabel('Product name').fill('Synthetic rice ' + suffix);
  await page.getByLabel('Product base unit').selectOption('kg');
  await page.getByRole('button', { name: 'Add product' }).click();
  await expect(page.getByRole('status')).toHaveText('Product added.');

  await page.getByRole('button', { name: 'New draft' }).click();
  await expect(page.getByRole('status')).toHaveText('Manual draft created.');
  await page.getByRole('combobox', { name: 'Supplier', exact: true }).selectOption({ label: 'Synthetic supplier ' + suffix });
  await page.getByLabel('Invoice number').fill('SYN-' + Date.now());
  await page.getByLabel('Invoice date').fill('2026-11-20');
  await page.getByRole('combobox', { name: 'Currency', exact: true }).selectOption('USD');
  await page.getByLabel('Freight in line prices').selectOption('excluded');
  await page.getByLabel('Invoice discount').fill('0.00');
  await page.getByLabel('Fees', { exact: true }).fill('0.00');
  await page.getByLabel('Invoice total').fill('20.00');
  await page.getByRole('button', { name: 'Add line' }).click();
  await page.getByRole('combobox', { name: 'Product', exact: true }).selectOption({ label: 'Synthetic rice ' + suffix + ' (kg)' });
  await page.getByLabel('Quantity', { exact: true }).fill('10');
  await page.getByRole('combobox', { name: 'Unit', exact: true }).selectOption('kg');
  await page.getByLabel('Subtotal before discounts and tax').fill('20.00');
  await page.getByLabel('Line discount').fill('0.00');
  await page.getByLabel('Tax', { exact: true }).fill('0.00');
  await page.getByLabel('Tax treatment').selectOption('nonrecoverable');
  await page.getByRole('button', { name: 'Save draft' }).click();
  await expect(page.getByRole('status')).toHaveText('Draft saved.');
  await page.getByRole('button', { name: 'Approve invoice', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('USD 20.00');
  await dialog.getByLabel('Reason').fill('Matched the synthetic source totals.');
  await dialog.getByRole('button', { name: 'Confirm approval' }).click();
  await expect(page.getByRole('status')).toHaveText('Invoice approved.');
  await expect(page.locator('.invoice-figures')).toContainText('Spending in USD20.001 approved invoice');
  await page.getByText('Price history', { exact: true }).click();
  await page.getByRole('button', { name: 'Show prices' }).click();
  await expect(page.getByRole('list', { name: 'Prices' }).getByRole('listitem')).toContainText('USD 2.00 per kg');

  await page.getByText('Upload an invoice file', { exact: true }).click();
  await page.getByLabel('Invoice file').setInputFiles({ name: 'synthetic-invoice.pdf', mimeType: 'application/pdf', buffer: pdf() });
  await page.getByRole('button', { name: 'Upload file' }).click();
  await expect(page.getByRole('status')).toContainText('File received and kept privately.');
  await expect(page.getByRole('region', { name: 'Source file' })).toContainText('PDF, 1 KB.');

  // The real scanner checks the stored bytes; ask the API until it has.
  let source: { bytes: number; scan: string; job: string } | undefined;
  await expect.poll(async () => {
    const list = await (await page.request.get('/api/v1/tenants/' + tenantId + '/documents', { headers: auth })).json() as
      { items: { source?: { bytes: number; scan: string; job: string } }[] };
    source = list.items.find(item => item.source)?.source;
    return source?.scan;
  }, { timeout: 120_000, intervals: [2_000] }).toBe('clean');
  expect(source!.bytes).toBe(pdf().length);
  testInfo.annotations.push({ type: 'upload', description: JSON.stringify(source) });

  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(page.viewportSize()!.width);
  expect(await page.evaluate(() => [localStorage.length, sessionStorage.length])).toEqual([0, 0]);
  expect(problems).toEqual([]);
  await page.screenshot({ path: testInfo.outputPath('uploaded.png'), fullPage: true });
});
