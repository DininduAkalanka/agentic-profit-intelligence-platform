import { expect, test } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { pdf } from '../fixtures/source-files';

function checkDisposableStack() {
  const project = basename(process.cwd());
  if (!/^profitguard-t04-test-[a-f0-9]{32}$/.test(project) || process.env.T04_COMPOSE_E2E !== '1') {
    throw new Error('Start the disposable Compose project from its unique test checkout.');
  }
  const docker = (...args: string[]) => execFileSync('docker', args, { encoding: 'utf8', windowsHide: true }).trim();
  const endpoint = process.env.DOCKER_CONTEXT || !process.env.DOCKER_HOST
    ? docker('context', 'inspect', '--format', '{{.Endpoints.docker.Host}}') : process.env.DOCKER_HOST;
  if (!endpoint.startsWith('unix:///') && !endpoint.startsWith('npipe:////./pipe/')) throw new Error('Local Docker required');
  function serviceId(service: string) {
    const id = docker('ps', '-q', '--filter', 'label=com.docker.compose.project=' + project,
      '--filter', 'label=com.docker.compose.service=' + service);
    if (!/^[a-f0-9]{12,64}$/.test(id)) throw new Error('Expected one running disposable ' + service + ' service');
    return id;
  }
  expect(docker('port', serviceId('ingress'), '3000/tcp')).toBe('127.0.0.1:3000');
  const mounts = docker('inspect', '--format', '{{range .Mounts}}{{println .Name .Destination}}{{end}}', serviceId('database'));
  expect(mounts.split(/\r?\n/)).toContain(project + '_tenant-data /var/lib/postgresql/data');
}

test('manual invoice against a disposable local database', async ({ page }, testInfo) => {
  test.skip(process.env.T04_LIVE_BROWSER !== '1', 'Opt in with T04_LIVE_BROWSER=1 against a disposable local Compose project');
  const origin = process.env.T04_BROWSER_ORIGIN;
  if (origin) {
    if (!/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/.test(origin) ||
        !/^profitguard-test-[a-f0-9-]{36}$/.test(process.env.T04_BROWSER_RUN ?? '') ||
        !process.env.T04_BROWSER_TOKEN) throw new Error('Disposable local harness required');
  } else {
    checkDisposableStack();
  }
  await page.setViewportSize({ width: 360, height: 900 });
  const pageErrors: string[] = [];
  page.on('pageerror', error => pageErrors.push(error.message));
  const expectedOrigin = origin ?? 'http://127.0.0.1:3000';
  await page.route('**/*', route => new URL(route.request().url()).origin === expectedOrigin
    ? route.continue() : route.abort());
  const response = await page.goto(expectedOrigin + '/invoices');
  expect(new URL(page.url()).origin).toBe(expectedOrigin);
  if (origin) {
    expect(response?.headers()['x-profitguard-test-run']).toBe(process.env.T04_BROWSER_RUN);
  }
  expect(response?.headers()['content-security-policy']).toMatch(/script-src [^;]*'nonce-/);

  await page.getByLabel('Synthetic session token').evaluate((input: HTMLInputElement, token) => { input.value = token; },
    origin ? process.env.T04_BROWSER_TOKEN! : readFileSync('.tools/t03-local/owner.token', 'utf8').trim());
  await page.getByRole('button', { name: 'Connect', exact: true }).click();
  const workspace = page.getByRole('region', { name: 'Workspace session' });
  await expect(workspace).toBeVisible();
  const suffix = String(Date.now());
  await expect(workspace.getByText('No workspaces are available for this session.')).toBeVisible();
  await workspace.getByLabel('Workspace name').fill('Invoice verification ' + suffix);
  await workspace.getByLabel('Default currency').selectOption('USD');
  await workspace.getByRole('button', { name: 'Create workspace' }).click();
  await expect(workspace.getByRole('combobox', { name: 'Workspace', exact: true }).locator('option:checked'))
    .toHaveText('Invoice verification ' + suffix + ' (owner)');

  await page.getByText('Suppliers and products', { exact: true }).click();
  await page.getByLabel('Supplier name').fill('Synthetic supplier ' + suffix);
  await page.getByRole('button', { name: 'Add supplier' }).click();
  await expect(page.getByRole('status')).toHaveText('Supplier added.');
  await page.getByLabel('Product name').fill('Synthetic rice ' + suffix);
  await page.getByLabel('Product base unit').selectOption('kg');
  await page.getByRole('button', { name: 'Add product' }).click();
  await expect(page.getByRole('status')).toHaveText('Product added.');

  await page.getByLabel('Pack supplier').selectOption({ label: 'Synthetic supplier ' + suffix });
  await page.getByLabel('Pack product').selectOption({ label: 'Synthetic rice ' + suffix });
  await page.getByLabel('Pack name').fill('Bag');
  await page.getByLabel('Amount in one pack (kg)').fill('10');
  await page.getByLabel('Where the size is stated').fill('Synthetic source');
  await page.getByRole('button', { name: 'Add pack size' }).click();
  await expect(page.getByRole('status')).toHaveText('Pack size added.');

  await page.getByRole('button', { name: 'New draft' }).click();
  await expect(page.getByRole('status')).toHaveText('Manual draft created.');
  await expect(page.getByRole('button', { name: 'Approve invoice', exact: true })).toBeDisabled();
  await page.getByRole('combobox', { name: 'Supplier', exact: true }).selectOption({ label: 'Synthetic supplier ' + suffix });
  await page.getByLabel('Invoice number').fill('SYN-' + suffix);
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
  await page.getByRole('button', { name: 'Add line' }).click();
  const second = page.getByRole('group', { name: 'Line 2' });
  await second.getByRole('combobox', { name: 'Product', exact: true }).selectOption({ label: 'Synthetic rice ' + suffix + ' (kg)' });
  await second.getByLabel('Quantity', { exact: true }).fill('3');
  await second.getByRole('combobox', { name: 'Unit', exact: true }).selectOption({ label: 'Bag (10 kg)' });
  for (const label of ['Subtotal before discounts and tax', 'Line discount', 'Tax']) await second.getByLabel(label, { exact: true }).fill('0.00');
  await second.getByLabel('Tax treatment').selectOption('nonrecoverable');
  await page.getByRole('button', { name: 'Save draft' }).click();
  await expect(page.getByRole('status')).toHaveText('Draft saved.');

  await page.getByRole('button', { name: 'Approve invoice', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('USD 20.00');
  await expect(dialog.getByLabel('Reason')).toBeFocused();
  await dialog.getByLabel('Reason').fill('Matched the synthetic source totals.');
  await dialog.getByRole('button', { name: 'Confirm approval' }).click();
  await expect(page.getByRole('status')).toHaveText('Invoice approved.');
  await expect(page.getByText('Approved', { exact: true })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('manual-invoice-approved.png'), fullPage: true });

  await expect(page.locator('.invoice-figures')).toContainText('Spending in USD20.001 approved invoice');
  await expect(page.locator('.invoice-figures')).toContainText('Waiting for review0');
  await page.getByText('Price history', { exact: true }).click();
  await page.getByRole('button', { name: 'Show prices' }).click();
  const prices = page.getByRole('list', { name: 'Prices' }).getByRole('listitem');
  await expect(prices).toHaveCount(2);
  await expect(prices.filter({ hasText: 'USD 2.00 per kg' })).toContainText('No earlier purchase to compare.');
  await page.getByText('Price history', { exact: true }).click();

  await page.getByRole('button', { name: 'Start amendment' }).click();
  await dialog.getByLabel('Reason').fill('Verify an alternative synthetic entry.');
  await dialog.getByRole('button', { name: 'Confirm amendment' }).click();
  await expect(page.getByRole('status')).toHaveText('Amendment draft created.');
  await page.getByRole('button', { name: 'Reject draft' }).click();
  await dialog.getByLabel('Reason').fill('Keep the initial synthetic approval.');
  await dialog.getByRole('button', { name: 'Confirm rejection' }).click();
  await expect(page.getByRole('status')).toHaveText('Draft rejected.');
  await expect(page.getByText(/Active approval/)).toBeVisible();

  await page.getByText('Upload an invoice file', { exact: true }).click();
  await page.getByLabel('Invoice file').setInputFiles({ name: 'synthetic-invoice.pdf', mimeType: 'application/pdf', buffer: pdf() });
  await page.getByRole('button', { name: 'Upload file' }).click();
  await expect(page.getByRole('status')).toContainText('File received and kept privately.');
  await expect(page.getByRole('region', { name: 'Source file' })).toContainText('PDF, 1 KB. Waiting for a virus scan');
  await expect(page.getByRole('button', { name: /Uploaded file/ })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('source-upload.png'), fullPage: true });

  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
  expect(await page.evaluate(() => [localStorage.length, sessionStorage.length])).toEqual([0, 0]);
  expect(pageErrors).toEqual([]);
});
