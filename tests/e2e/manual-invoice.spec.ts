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

  await expect(page.getByText('The request conflicts with a saved change.', { exact: false })).toBeInViewport();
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

const emptyFields = { supplierId: null, invoiceNumber: 'SYN-001', date: null, currency: null, freightBasis: null,
  headerDiscount: null, fees: null, total: null, lines: [] };

async function openInvoice(page: import('@playwright/test').Page, record: object, save?: (token: string | undefined) => { status: number; json: object }) {
  const bodies: unknown[] = [];
  await page.route('**/api/v1/**', async route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path === documentPath && request.method() === 'PUT' && save) {
      bodies.push(request.postDataJSON());
      await route.fulfill(save(request.headers().authorization));
    } else if (path === documentPath) await route.fulfill({ json: record });
    else if (path === '/api/v1/tenants') await route.fulfill({ json: { items: [{ id: tenant, name: 'Synthetic workspace', role: 'reviewer' }], nextCursor: null } });
    else if (path === root + '/suppliers') await route.fulfill({ json: { items: [
      { id: '00000000-0000-4000-8000-00000000000a', name: 'Zebra foods' }, { id: '00000000-0000-4000-8000-00000000000b', name: 'apple farm' }], nextCursor: null } });
    else await route.fulfill({ json: { items: [], nextCursor: null } });
  });
  await page.goto('/invoices/' + documentId + '/review?workspace=' + tenant);
  await page.getByLabel('Synthetic session token').fill('first-session');
  await page.getByRole('button', { name: 'Connect', exact: true }).click();
  await expect(page.getByLabel('Invoice number')).toBeVisible();
  return bodies;
}
const openRecord = { documentId, invoiceNumber: 'SYN-001', revision: 1, state: 'needs_review', approvedRevision: null,
  draft: emptyFields, approvedDraft: null, validation: { reason: 'incomplete_draft', difference: null } };

test('an expired session can be renewed without losing unsaved work', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 800 });
  const bodies = await openInvoice(page, openRecord, token => token === 'Bearer first-session'
    ? { status: 401, json: { code: 'invalid_session' } }
    : { status: 200, json: { ...openRecord, revision: 2, invoiceNumber: 'SYN-EDITED', draft: { ...emptyFields, invoiceNumber: 'SYN-EDITED' } } });
  const number = page.getByLabel('Invoice number');
  await number.fill('SYN-EDITED');
  await page.getByRole('button', { name: 'Save draft' }).click();
  const renew = page.getByRole('form', { name: 'Session expired' });
  await expect(renew).toContainText('unsaved changes');
  await expect(renew.getByLabel('Synthetic session token')).toBeFocused();
  await expect(renew.getByLabel('Synthetic session token')).toBeInViewport();
  await expect(number).toHaveValue('SYN-EDITED');
  await renew.getByLabel('Synthetic session token').fill('second-session');
  await renew.getByRole('button', { name: 'Reconnect' }).click();
  await expect(renew).toBeHidden();
  await expect(number).toHaveValue('SYN-EDITED');
  await page.getByRole('button', { name: 'Save draft' }).click();
  await expect(page.getByRole('status')).toHaveText('Draft saved.');
  expect(bodies).toHaveLength(2);
  expect(bodies[1]).toEqual(bodies[0]);
  expect(await page.evaluate(() => [localStorage.length, sessionStorage.length])).toEqual([0, 0]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
});

test('leaving the page asks first only when there is unsaved work', async ({ page }) => {
  await openInvoice(page, openRecord);
  const prompts: string[] = [];
  page.on('dialog', async dialog => { prompts.push(dialog.type()); await dialog.dismiss(); });
  await page.getByLabel('Invoice number').fill('SYN-EDITED');
  await page.getByRole('link', { name: 'ProfitGuard AI' }).click({ noWaitAfter: true });
  await expect.poll(() => prompts).toEqual(['beforeunload']);
  await expect(page.getByLabel('Invoice number')).toHaveValue('SYN-EDITED');
  await page.getByRole('button', { name: 'Discard changes' }).click();
  await page.getByRole('link', { name: 'ProfitGuard AI' }).click();
  await expect(page.getByRole('heading', { name: 'Invoice review' })).toBeVisible();
  expect(prompts).toEqual(['beforeunload']);
});

test('a rejected amendment still shows the approved invoice', async ({ page }) => {
  await openInvoice(page, { ...openRecord, revision: 4, state: 'rejected', approvedRevision: 2, invoiceNumber: 'SYN-APPROVED',
    draft: { ...emptyFields, invoiceNumber: 'SYN-REJECTED', total: '99.00' },
    approvedDraft: { ...emptyFields, invoiceNumber: 'SYN-APPROVED', total: '20.00' }, validation: { reason: 'total_mismatch', difference: '79.00' } });
  const number = page.getByLabel('Invoice number');
  await expect(number).toHaveValue('SYN-APPROVED');
  await expect(page.getByLabel('Invoice total')).toHaveValue('20.00');
  await expect(page.locator('.invoice-badge')).toHaveText('Approved');
  await expect(page.getByText('79.00', { exact: false })).toBeHidden();
  await page.getByRole('button', { name: 'Show rejected amendment' }).click();
  await expect(number).toHaveValue('SYN-REJECTED');
  await expect(page.locator('.invoice-badge')).toHaveText('Rejected');
  await page.getByRole('button', { name: 'Show approved invoice' }).click();
  await expect(number).toHaveValue('SYN-APPROVED');
  await expect(number).toBeDisabled();
});

test('supplier choices are alphabetical', async ({ page }) => {
  await openInvoice(page, openRecord);
  await expect(page.getByRole('combobox', { name: 'Supplier', exact: true }).locator('option')).toHaveText(['Choose a supplier', 'apple farm', 'Zebra foods']);
});
