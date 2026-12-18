import { expect, test } from '@playwright/test';

const tenant = '00000000-0000-4000-8000-000000000001';
const documentId = '00000000-0000-4000-8000-000000000002';
const root = '/api/v1/tenants/' + tenant;
const emptyOverview = { asOf: '2026-11-30T00:00:00.000Z', spend: [], pendingReview: 0, openAlerts: { count: 0, more: false }, recent: [] };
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
    if (path === root + '/dashboard') {
      await route.fulfill({ json: emptyOverview });
      return;
    }
    if ([root + '/suppliers', root + '/products', root + '/documents', root + '/alerts'].includes(path)) {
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
        : path === root + '/dashboard' ? emptyOverview : { items: [], nextCursor: null } });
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
    else await route.fulfill({ json: path === root + '/dashboard' ? emptyOverview : { items: [], nextCursor: null } });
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
  await expect(page.getByRole('heading', { name: 'See every price rise on your supplier invoices.' })).toBeVisible();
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

test('a pack size can be added and chosen on an invoice line', async ({ page }) => {
  const supplierId = '00000000-0000-4000-8000-00000000000a', productId = '00000000-0000-4000-8000-00000000000c';
  const mappingId = '00000000-0000-4000-8000-00000000000d';
  const bodies = await openInvoice(page, openRecord, () => ({ status: 409, json: { code: 'revision_conflict' } }));
  const packs: object[] = [];
  let posted: unknown;
  await page.route('**/unit-mappings**', async route => {
    if (route.request().method() === 'POST') {
      posted = route.request().postDataJSON();
      packs.push({ id: mappingId, version: 1, ...route.request().postDataJSON() });
      await route.fulfill({ status: 201, json: packs[0]! });
    } else {
      const wanted = new URL(route.request().url()).searchParams.get('supplierId');
      await route.fulfill({ json: { items: wanted === supplierId ? packs : [], nextCursor: null } });
    }
  });
  await page.route('**/products', route => route.fulfill({ status: 201, json: { id: productId, name: 'Rice', baseUnit: 'kg' } }));
  await page.getByText('Suppliers and products', { exact: true }).click();
  await page.getByLabel('Product name').fill('Rice');
  await page.getByLabel('Product base unit').selectOption('kg');
  await page.getByRole('button', { name: 'Add product' }).click();
  await page.getByRole('combobox', { name: 'Supplier', exact: true }).selectOption(supplierId);
  await page.getByLabel('Pack supplier').selectOption(supplierId);
  await page.getByLabel('Pack product').selectOption(productId);
  await page.getByLabel('Pack name').fill('Bag');
  await page.getByLabel('Amount in one pack (kg)').fill('10');
  await page.getByLabel('Where the size is stated').fill('Source invoice');
  await page.getByRole('button', { name: 'Add pack size' }).click();
  await expect(page.getByRole('status')).toHaveText('Pack size added.');
  expect(posted).toEqual({ supplierId, productId, label: 'Bag', baseUnitsPerPack: '10', evidence: 'Source invoice' });

  await page.getByRole('button', { name: 'Add line' }).click();
  const unit = page.getByRole('combobox', { name: 'Unit', exact: true });
  await expect(unit.locator('option', { hasText: 'Bag' })).toHaveCount(0);
  await page.getByRole('combobox', { name: 'Product', exact: true }).selectOption(productId);
  await unit.selectOption({ label: 'Bag (10 kg)' });
  await page.getByRole('button', { name: 'Save draft' }).click();
  await expect.poll(() => bodies.length).toBe(1);
  expect(bodies[0]).toMatchObject({ draft: { supplierId, lines: [{ productId, unit: 'pack', mappingId }] } });
});

test('changing the supplier clears a pack that no longer applies', async ({ page }) => {
  const supplierId = '00000000-0000-4000-8000-00000000000a', other = '00000000-0000-4000-8000-00000000000b';
  const line = { productId: '00000000-0000-4000-8000-00000000000c', quantity: '1', unit: 'pack', mappingId: '00000000-0000-4000-8000-00000000000d',
    subtotal: null, lineDiscount: null, discountEligible: null, tax: null, taxTreatment: null };
  await openInvoice(page, { ...openRecord, draft: { ...emptyFields, supplierId, lines: [line] } });
  const unit = page.getByRole('combobox', { name: 'Unit', exact: true });
  await expect(unit.locator('option:checked')).toHaveText('Saved pack size');
  await page.getByRole('combobox', { name: 'Supplier', exact: true }).selectOption(other);
  await expect(unit).toHaveValue('');
});

test('a session that expires while pack sizes load can be renewed', async ({ page }) => {
  const supplierId = '00000000-0000-4000-8000-00000000000a';
  await openInvoice(page, openRecord);
  let renewed = false;
  await page.route('**/unit-mappings**', async route => {
    renewed = route.request().headers().authorization === 'Bearer second-session';
    await route.fulfill(renewed ? { json: { items: [], nextCursor: null } } : { status: 401, json: { code: 'invalid_session' } });
  });
  await page.getByRole('combobox', { name: 'Supplier', exact: true }).selectOption(supplierId);
  const renew = page.getByRole('form', { name: 'Session expired' });
  await renew.getByLabel('Synthetic session token').fill('second-session');
  await renew.getByRole('button', { name: 'Reconnect' }).click();
  await expect(renew).toBeHidden();
  expect(renewed).toBe(true);
  await expect(page.getByRole('combobox', { name: 'Supplier', exact: true })).toHaveValue(supplierId);
});

test('a CSV file shows its errors, then imports after a repeat warning', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 800 });
  await openInvoice(page, openRecord);
  const calls: { type: string | undefined; body: string | null; query: string; key: string | undefined }[] = [];
  await page.route('**/documents{,?*}', async route => {
    const request = route.request();
    if (request.method() !== 'POST') {
      await route.fulfill({ json: { items: [{ documentId, revision: 1, state: 'needs_review', approvedRevision: null, invoiceNumber: 'FROM-CSV' }], nextCursor: null } });
      return;
    }
    calls.push({ type: request.headers()['content-type'], body: request.postData(), query: new URL(request.url()).search, key: request.headers()['idempotency-key'] });
    if (calls.length === 1) await route.fulfill({ status: 422, json: { code: 'invalid_csv', errors: [{ row: 3, column: 'product', code: 'unknown_product' }] } });
    else if (calls.length === 2) await route.fulfill({ status: 409, json: { code: 'duplicate_file' } });
    else await route.fulfill({ status: 201, json: { sha256: 'x', documents: [{ documentId, reference: 'A', lines: 1 }] } });
  });
  await page.getByText('Import from CSV', { exact: true }).click();
  await expect(page.getByRole('link', { name: 'Download the template' })).toHaveAttribute('download', 'invoice-import-v1.csv');
  const file = page.getByLabel('CSV file');
  await file.setInputFiles({ name: 'a.csv', mimeType: 'text/csv', buffer: Buffer.from('first') });
  await page.getByRole('button', { name: 'Import drafts' }).click();
  await expect(page.getByText('Row 3, product')).toBeVisible();
  await expect(page.getByText('Nothing was imported.', { exact: false })).toBeVisible();
  await file.setInputFiles({ name: 'b.csv', mimeType: 'text/csv', buffer: Buffer.from('second') });
  await expect(page.getByText('Row 3, product')).toBeHidden();
  await page.getByRole('button', { name: 'Import drafts' }).click();
  await expect(page.getByText('This file was imported before.', { exact: false })).toBeVisible();
  await page.getByRole('button', { name: 'Import again' }).click();
  await expect(page.getByRole('status')).toHaveText('1 draft imported. Review it before approval.');
  await expect(page.getByRole('button', { name: /FROM-CSV/ })).toBeVisible();
  expect(calls.map(call => [call.type, call.body, call.query])).toEqual([['text/csv', 'first', ''], ['text/csv', 'second', ''], ['text/csv', 'second', '?repeat=true']]);
  expect(new Set(calls.map(call => call.key)).size).toBe(3);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
});

test('values read from a file show the words behind them, as text only', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 800 });
  const source = { mediaType: 'application/pdf', bytes: 2048, sha256: 'ab'.repeat(32), scan: 'clean', jobId: '00000000-0000-4000-8000-000000000009', job: 'needs_review' };
  await openInvoice(page, { ...openRecord, source, evidence: [
    { field: 'invoiceNumber', lineId: 'p1-l2', text: 'Invoice No: SYN-001 <img src=x onerror=alert(1)>' },
    { field: 'total', lineId: 'p2-l1', text: 'Total USD ' + '62.50'.repeat(30) }] });
  const card = page.getByRole('region', { name: 'Source file' });
  await expect(card).toContainText('Reading finished. Check every proposed value against the file');
  await expect(card.getByRole('term')).toHaveText(['Invoice number, page 1', 'Total, page 2']);
  await expect(card.getByRole('definition').first()).toHaveText('Invoice No: SYN-001 <img src=x onerror=alert(1)>');
  await expect(card.locator('img')).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
  await card.screenshot({ path: test.info().outputPath('evidence.png') });
});

test('an invoice file is checked, retried with the same key and shown as waiting for a scan', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 800 });
  await openInvoice(page, openRecord);
  const source = { mediaType: 'application/pdf', bytes: 2048, sha256: 'ab'.repeat(32), scan: 'pending', jobId: '00000000-0000-4000-8000-000000000009', job: 'awaiting_scan' };
  const uploaded = { ...openRecord, invoiceNumber: null, draft: null, source };
  const calls: { type: string | undefined; size: number; key: string | undefined }[] = [];
  await page.route('**/documents{,?*}', async route => {
    const request = route.request();
    if (request.method() !== 'POST') {
      await route.fulfill({ json: { items: calls.length > 2 ? [{ ...uploaded, draft: undefined }] : [], nextCursor: null } });
      return;
    }
    calls.push({ type: request.headers()['content-type'], size: request.postDataBuffer()?.length ?? 0, key: request.headers()['idempotency-key'] });
    if (calls.length === 1) await route.fulfill({ status: 422, json: { code: 'unsafe_pdf' } });
    else if (calls.length === 2) await route.fulfill({ status: 503, json: { code: 'database_unavailable' } });
    else await route.fulfill({ status: 202, json: { documentId, revision: 1, state: 'needs_review', source } });
  });
  await page.route('**' + documentPath, route => route.fulfill({ json: uploaded }));
  await page.getByText('Upload an invoice file', { exact: true }).click();
  await expect(page.getByRole('note')).toHaveText('Test invoices only: do not upload real invoices. Nothing reads a file until a virus scan finds it clean.');
  const file = page.getByLabel('Invoice file');
  await file.setInputFiles({ name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('not an invoice') });
  await page.getByRole('button', { name: 'Upload file' }).click();
  await expect(page.getByText('Choose a PDF, PNG or JPEG file.')).toBeVisible();
  expect(calls).toHaveLength(0);
  await file.setInputFiles({ name: 'scan.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.7 synthetic %%EOF') });
  await page.getByRole('button', { name: 'Upload file' }).click();
  await expect(page.locator('.invoice-alert')).toContainText('encrypted or contains scripts');
  await page.getByRole('button', { name: 'Upload file' }).click();
  await expect(page.locator('.invoice-alert')).toContainText('temporarily unavailable');
  await page.getByRole('button', { name: 'Upload file' }).click();
  await expect(page.getByRole('status')).toContainText('File received and kept privately.');
  await expect(page.getByRole('button', { name: /Uploaded file/ })).toBeVisible();
  await expect(page.getByRole('region', { name: 'Source file' })).toContainText('PDF, 2 KB. Waiting for a virus scan');
  expect(calls.map(call => call.type)).toEqual(['application/pdf', 'application/pdf', 'application/pdf']);
  expect(calls.every(call => call.size === 24)).toBe(true);
  // A failed attempt is retried with the same key, so the API cannot store the file twice.
  expect(new Set(calls.map(call => call.key)).size).toBe(1);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
});

for (const role of ['reviewer', 'viewer']) test('price history explains each change to a ' + role, async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 360, height: 800 });
  const product = { id: '00000000-0000-4000-8000-000000000004', name: 'Synthetic rice', baseUnit: 'kg' };
  const entry = (invoiceNumber: string, date: string, unitCost: string) => ({ lineId: invoiceNumber, invoiceId: documentId, invoiceNumber, date, unitCost,
    supplier: { id: 's', name: 'Synthetic supplier' }, product, currency: 'USD', baseUnit: 'kg', taxTreatment: 'recoverable', reason: 'missing_baseline', comparison: null });
  const queries: string[] = [];
  let listed = 0;
  await page.route('**/api/v1/**', async route => {
    const url = new URL(route.request().url());
    let json: unknown = { items: [], nextCursor: null };
    if (url.pathname === '/api/v1/tenants') json = { items: [{ id: tenant, name: 'Synthetic workspace', role }], nextCursor: null };
    if (url.pathname === root + '/products') json = { items: [product], nextCursor: null };
    if (url.pathname === root + '/dashboard') json = { ...emptyOverview, pendingReview: null };
    if (url.pathname === root + '/documents') listed += 1;
    if (url.pathname === documentPath) {
      json = { documentId, invoiceNumber: 'INV-1', revision: 1, state: 'needs_review', approvedRevision: null,
        draft: null, approvedDraft: null, validation: { reason: 'incomplete_draft', difference: null } };
    }
    if (url.pathname === root + '/price-observations') {
      queries.push(url.search);
      json = url.searchParams.has('after') ? { items: [entry('INV-1', '2026-11-01', '2.000000')], nextCursor: null }
        : { items: [{ ...entry('INV-2', '2026-11-03', '2.400000'), reason: null, comparison: {
          baseline: entry('INV-1', '2026-11-01', '2.000000'), changePct: '20.00', estimatedImpact: '12.00', increaseAlert: true } }], nextCursor: 'INV-2' };
    }
    await route.fulfill({ json });
  });
  await page.goto('/invoices');
  await page.getByLabel('Synthetic session token').fill('synthetic-ui-fixture');
  await page.getByRole('button', { name: 'Connect', exact: true }).click();
  await page.getByText('Price history', { exact: true }).click();
  await page.getByLabel('Price product').selectOption({ label: 'Synthetic rice' });
  await page.getByRole('button', { name: 'Show prices' }).click();
  const items = page.getByRole('list', { name: 'Prices' }).getByRole('listitem');
  await expect(items.first()).toContainText('USD 2.40 per kg');
  await expect(items.first()).toContainText('Up 20.00%');
  await expect(items.first()).toContainText('Estimated extra cost for this purchase: USD 12.00');
  await expect(items.first()).toContainText('Before: USD 2.00 per kg on 2026-11-01');
  await page.getByRole('button', { name: 'More prices' }).click();
  await expect(items.nth(1)).toContainText('No earlier purchase to compare.');
  expect(queries).toEqual(['?productId=' + product.id, '?productId=' + product.id + '&after=INV-2']);
  expect(listed).toBe(role === 'viewer' ? 0 : 1);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
  await page.screenshot({ path: testInfo.outputPath('price-history.png'), fullPage: true });
  const source = items.nth(1).getByRole('button', { name: 'invoice INV-1' });
  if (role === 'viewer') {
    await expect(source).toHaveCount(0);
  } else {
    await source.click();
    await expect(page.getByLabel('Invoice number')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Show prices' })).toBeHidden();
  }
});

test('a possible duplicate blocks approval until it is marked as different', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 360, height: 800 });
  const other = '00000000-0000-4000-8000-000000000009';
  const draft = { ...emptyFields, supplierId: '00000000-0000-4000-8000-00000000000a', currency: 'USD', total: '20.00', date: '2026-11-02' };
  const ready = { ...openRecord, revision: 2, draft, validation: { reason: null, difference: '0.00' }, duplicates: [] as object[] };
  const duplicate = { documentId: other, revision: 4, invoiceNumber: 'syn-001', date: '2026-11-01', currency: 'USD', total: '20.00', lines: 3, distinctReason: null as string | null };
  await openInvoice(page, ready);
  await expect(page.getByRole('heading', { name: 'Possible duplicate' })).toBeHidden();
  const bodies: unknown[] = [];
  await page.route('**/documents/' + documentId + '/*', async route => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/approve')) {
      ready.duplicates = [duplicate];
      await route.fulfill({ status: 409, json: { code: 'duplicate_invoice' } });
    } else if (path.endsWith('/distinct')) {
      bodies.push(route.request().postDataJSON());
      await route.fulfill({ json: { ...ready, duplicates: [{ ...duplicate, distinctReason: 'Second delivery' }] } });
    } else await route.fulfill({ json: ready });
  });
  const approve = page.getByRole('button', { name: 'Approve invoice', exact: true });
  const dialog = page.getByRole('dialog');
  await approve.click();
  await dialog.getByLabel('Reason').fill('Checked');
  await dialog.getByRole('button', { name: 'Confirm approval' }).click();
  await expect(dialog).toBeHidden();
  await expect(page.locator('.invoice-alert')).toContainText('same supplier, number, currency and total');
  const notice = page.getByRole('region', { name: 'Possible duplicate' });
  await expect(notice.getByRole('row', { name: 'Date 2026-11-02 2026-11-01' })).toBeVisible();
  await expect(notice.getByRole('row', { name: 'Total USD 20.00 USD 20.00' })).toBeVisible();
  await expect(approve).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Reject draft' })).toBeEnabled();
  await page.screenshot({ path: testInfo.outputPath('duplicate.png'), fullPage: true });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
  await notice.getByRole('button', { name: 'Mark as different' }).click();
  await dialog.getByLabel('Reason').fill('Second delivery');
  await dialog.getByRole('button', { name: 'Confirm difference' }).click();
  await expect(page.getByRole('status')).toHaveText('Marked as different.');
  expect(bodies).toEqual([{ expectedRevision: 2, duplicateId: other, duplicateRevision: 4, reason: 'Second delivery' }]);
  await expect(notice).toContainText('Marked as different: Second delivery');
  await expect(notice.getByRole('button', { name: 'Mark as different' })).toHaveCount(0);
  await expect(approve).toBeEnabled();
});

test('a reviewer works through price alerts', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 360, height: 800 });
  const source = (lineId: string, invoiceNumber: string, date: string, unitCost: string) => ({ lineId, invoiceId: documentId, invoiceNumber, date, unitCost });
  const entry = (lineId: string, product: string) => ({ ...source(lineId, 'INV-' + lineId, '2026-11-03', '2.400000'), supplier: { id: 's', name: 'Synthetic supplier' },
    product: { id: 'p', name: product }, currency: 'USD', baseUnit: 'kg', taxTreatment: 'recoverable', type: 'price_increase', status: 'open', version: 0, decision: null,
    comparison: { baseline: source('base', 'INV-0', '2026-11-01', '2.000000'), changePct: '20.00', estimatedImpact: '12.00', increaseAlert: true } });
  let open = [entry('1', 'Rice'), entry('2', 'Flour')];
  const queries: string[] = [], bodies: unknown[] = [];
  await openInvoice(page, openRecord);
  await page.route('**/alerts{,/*,?*}', async route => {
    const request = route.request(), url = new URL(request.url());
    if (request.method() === 'PATCH') {
      const id = url.pathname.split('/').at(-1);
      bodies.push([id, request.postDataJSON()]);
      open = open.filter(item => item.lineId !== id);
      await route.fulfill(id === '2' ? { status: 409, json: { code: 'alert_changed' } } : { json: {} });
    } else {
      queries.push(url.search);
      await route.fulfill({ json: { items: url.searchParams.get('status') === 'open' ? open : [], nextCursor: null } });
    }
  });
  await page.reload();
  await page.getByLabel('Synthetic session token').fill('first-session');
  await page.getByRole('button', { name: 'Connect', exact: true }).click();
  await page.getByText('Price alerts (2)', { exact: true }).click();
  const items = page.getByRole('list', { name: 'Price alerts' }).getByRole('listitem');
  await expect(items.first()).toContainText('Up 20.00%');
  await page.screenshot({ path: testInfo.outputPath('alerts.png'), fullPage: true });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
  await items.first().getByRole('button', { name: 'Acknowledge' }).click();
  const reason = page.getByLabel('Reason', { exact: true }).locator('visible=true');
  await expect(reason).toBeFocused();
  await reason.fill('Supplier raised it');
  await page.getByRole('button', { name: 'Confirm acknowledge' }).click();
  await expect(page.getByRole('status')).toHaveText('Alert acknowledged.');
  await expect(page.getByText('Price alerts (1)', { exact: true })).toBeVisible();
  await items.first().getByRole('button', { name: 'Dismiss' }).click();
  await reason.fill('One-off');
  await page.getByRole('button', { name: 'Confirm dismiss' }).click();
  await expect(page.locator('.invoice-alert')).toContainText('This alert has changed.');
  await expect(page.getByText('No open price alerts.')).toBeVisible();
  await page.getByLabel('Alert status').selectOption('dismissed');
  await expect(page.getByText('No dismissed price alerts.')).toBeVisible();
  expect(bodies).toEqual([
    ['1', { baselineLineId: 'base', expectedVersion: 0, status: 'acknowledged', reason: 'Supplier raised it' }],
    ['2', { baselineLineId: 'base', expectedVersion: 0, status: 'dismissed', reason: 'One-off' }]]);
  expect(queries).toEqual(['?status=open', '?status=open', '?status=open', '?status=dismissed']);
});

test('the overview shows the figures, filters them and says when they are out of date', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 360, height: 800 });
  const supplier = { id: '00000000-0000-4000-8000-00000000000a', name: 'Zebra foods' };
  const figures = { asOf: '2026-11-30T09:30:00.000Z', pendingReview: 4, openAlerts: { count: 100, more: true },
    spend: [{ currency: 'LKR', invoices: 1, total: '1234567.50' }, { currency: 'USD', invoices: 12, total: '305.35' }],
    recent: [{ invoiceId: documentId, revision: 2, invoiceNumber: 'INV-9', date: '2026-11-20', supplier: 'Zebra foods', currency: 'USD', total: '1200.00', approvedAt: '2026-11-21T00:00:00.000Z' }] };
  const queries: string[] = [];
  let failing = false;
  await page.route('**/api/v1/**', async route => {
    const url = new URL(route.request().url());
    if (url.pathname === root + '/dashboard') {
      queries.push(url.search);
      await route.fulfill(failing ? { status: 503, json: { code: 'database_unavailable' } } : { json: figures });
    } else if (url.pathname === '/api/v1/tenants') await route.fulfill({ json: { items: [{ id: tenant, name: 'Synthetic workspace', role: 'reviewer' }], nextCursor: null } });
    else if (url.pathname === documentPath) await route.fulfill({ json: openRecord });
    else await route.fulfill({ json: { items: url.pathname === root + '/suppliers' ? [supplier] : [], nextCursor: null } });
  });
  await page.goto('/invoices');
  await page.getByLabel('Synthetic session token').fill('first-session');
  await page.getByRole('button', { name: 'Connect', exact: true }).click();
  await expect(page.getByText('1,234,567.50')).toBeVisible();
  await expect(page.getByText('305.35')).toBeVisible();
  await expect(page.getByText('12 approved invoices')).toBeVisible();
  await expect(page.getByText('It is not profit.', { exact: false })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('overview.png'), fullPage: true });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
  await expect(page.getByLabel('Alert status')).toBeHidden();
  await page.getByRole('button', { name: 'See alerts' }).click();
  await expect(page.getByLabel('Alert status')).toBeInViewport();
  await page.getByLabel('Overview supplier').selectOption({ label: 'Zebra foods' });
  await page.getByLabel('From', { exact: true }).fill('2026-11-01');
  failing = true;
  await page.getByRole('button', { name: 'Update', exact: true }).click();
  await expect(page.getByText('may be out of date', { exact: false })).toBeVisible();
  await expect(page.getByText('305.35')).toBeVisible();
  failing = false;
  await page.getByRole('button', { name: 'Update', exact: true }).click();
  await expect(page.getByText('may be out of date', { exact: false })).toBeHidden();
  const filter = '?supplierId=' + supplier.id + '&from=2026-11-01';
  expect(queries).toEqual(['', filter, filter]);
  await page.getByRole('button', { name: 'INV-9' }).click();
  await expect(page.getByRole('heading', { name: 'SYN-001' })).toBeInViewport();
  await expect(page.getByLabel('Invoice number')).toBeVisible();
});

test('an uploaded file shows each step of its scan and reading without a reload', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 800 });
  const source = { mediaType: 'application/pdf', bytes: 2048, sha256: 'ab'.repeat(32), scan: 'pending', jobId: 'job-1', job: 'awaiting_scan' };
  const steps = [source, { ...source, scan: 'clean', job: 'queued' }, { ...source, scan: 'clean', job: 'needs_review' }];
  let checks = 0;
  await openInvoice(page, { ...openRecord, source });
  await page.route('**' + documentPath, route => {
    checks += 1;
    return route.fulfill({ json: { ...openRecord, source: steps[Math.min(checks, steps.length - 1)] } });
  });
  const file = page.getByRole('region', { name: 'Source file' });
  await expect(file).toContainText('Waiting for a virus scan');
  await expect(file).toContainText('Scanned. Waiting to be read.', { timeout: 6_000 });
  await expect(file).toContainText('Reading finished.', { timeout: 10_000 });
  // Nothing more happens without a person, so the page stops asking.
  const after = checks;
  await page.waitForTimeout(9_000);
  expect(checks).toBe(after);
});

test('checking a file never replaces unsaved typing; a new revision is offered as a reload', async ({ page }) => {
  await page.setViewportSize({ width: 768, height: 900 });
  const source = { mediaType: 'application/pdf', bytes: 2048, sha256: 'ab'.repeat(32), scan: 'pending', jobId: 'job-1', job: 'awaiting_scan' };
  await openInvoice(page, { ...openRecord, source });
  await page.getByLabel('Invoice number').fill('TYPED-BY-HAND');
  await page.route('**' + documentPath, route => route.fulfill({ json: { ...openRecord, revision: 2, invoiceNumber: 'READ-FROM-FILE',
    draft: { ...emptyFields, invoiceNumber: 'READ-FROM-FILE' }, source: { ...source, scan: 'clean', job: 'needs_review' } } }));
  await expect(page.getByRole('region', { name: 'Source file' })).toContainText('Reading finished.', { timeout: 6_000 });
  await expect(page.getByLabel('Invoice number')).toHaveValue('TYPED-BY-HAND');
  await expect(page.getByText('Reloading replaces unsaved changes with the latest saved revision.')).toBeVisible();
});
