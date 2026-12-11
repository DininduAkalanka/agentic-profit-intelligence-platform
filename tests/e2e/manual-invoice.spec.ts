import { expect, test } from '@playwright/test';

const tenant = '00000000-0000-4000-8000-000000000001';
const documentId = '00000000-0000-4000-8000-000000000002';
const root = '/api/v1/tenants/' + tenant;
const documentPath = root + '/documents/' + documentId + '/draft';

test('stale edits reload the saved revision before another approval attempt', async ({ page }) => {
  await page.setViewportSize({ width: 768, height: 900 });
  let revision = 1;
  let invoiceNumber = 'SYN-001';
  const draft = () => ({
    supplierId: null, invoiceNumber, date: null, currency: null, freightBasis: null,
    headerDiscount: null, fees: null, total: null, lines: [],
  });
  const requests: unknown[] = [];
  await page.route('**/api/v1/**', async route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const method = request.method();
    expect(request.headers().authorization).toBe('Bearer synthetic-ui-fixture');
    if (path === documentPath && method === 'PUT') {
      requests.push(request.postDataJSON());
      revision += 1;
      invoiceNumber = 'SYN-FROM-OTHER-REVIEWER';
      await route.fulfill({ status: 409, json: { code: 'revision_conflict' } });
      return;
    }
    if (path === documentPath && method === 'GET') {
      await route.fulfill({ json: {
        documentId, invoiceNumber, revision, state: 'needs_review', approvedRevision: null,
        draft: draft(), validation: { reason: 'incomplete_draft', difference: null },
      } });
      return;
    }
    if (path === '/api/v1/tenants') {
      await route.fulfill({ json: { items: [{ id: tenant, name: 'Synthetic workspace', role: 'reviewer' }], nextCursor: null } });
      return;
    }
    if ([root + '/suppliers', root + '/products', root + '/documents'].includes(path)) {
      await route.fulfill({ json: { items: [], nextCursor: null } });
      return;
    }
    throw new Error('Unexpected local API route: ' + method + ' ' + path);
  });

  const response = await page.goto('/invoices/' + documentId + '/review?workspace=' + tenant);
  expect(response?.headers()['content-security-policy']).toMatch(/script-src [^;]*'nonce-/);
  await page.keyboard.press('Tab');
  await expect(page.getByRole('link', { name: 'Skip to invoice workspace' })).toBeFocused();
  await page.keyboard.press('Enter');
  await page.getByLabel('Synthetic session token').fill('synthetic-ui-fixture');
  await page.getByRole('button', { name: 'Connect', exact: true }).click();
  const input = page.getByLabel('Invoice number');
  await expect(input).toHaveValue('SYN-001');
  await input.fill('SYN-STALE-EDIT');
  await page.getByRole('button', { name: 'Save draft' }).click();

  await expect(page.getByText('The request conflicts with a saved change.', { exact: false })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Approve invoice', exact: true })).toBeDisabled();
  await page.getByRole('button', { name: 'Reload latest revision' }).click();
  await expect(input).toHaveValue('SYN-FROM-OTHER-REVIEWER');
  expect(requests).toEqual([{ expectedRevision: 1, draft: {
    supplierId: null, invoiceNumber: 'SYN-STALE-EDIT', date: null, currency: null, freightBasis: null,
    headerDiscount: null, fees: null, total: null, lines: [],
  } }]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(768);
});

test('a repeated supplier or product name explains the conflict and keeps the entry', async ({ page }) => {
  await page.route('**/api/v1/**', async route => {
    const path = new URL(route.request().url()).pathname;
    if (route.request().method() === 'POST') {
      const code = path.endsWith('/suppliers') ? 'duplicate_supplier' : 'duplicate_product';
      await route.fulfill({ status: 409, json: { code } });
    } else {
      await route.fulfill({ json: path === '/api/v1/tenants'
        ? { items: [{ id: tenant, name: 'Synthetic workspace', role: 'owner' }], nextCursor: null }
        : { items: [], nextCursor: null } });
    }
  });
  await page.goto('/invoices');
  await page.getByLabel('Synthetic session token').fill('synthetic-ui-fixture');
  await page.getByRole('button', { name: 'Connect', exact: true }).click();
  await page.getByText('Suppliers and products', { exact: true }).click();
  const supplier = page.getByLabel('Supplier name');
  await supplier.fill('Synthetic supplier');
  await page.getByRole('button', { name: 'Add supplier' }).click();
  await expect(page.locator('.invoice-alert')).toContainText('supplier with this name already exists');
  await expect(supplier).toHaveValue('Synthetic supplier');
  await page.getByLabel('Product name').fill('Synthetic rice');
  await page.getByLabel('Product base unit').selectOption('kg');
  await page.getByRole('button', { name: 'Add product' }).click();
  await expect(page.locator('.invoice-alert')).toContainText('product with this name already exists');
});
