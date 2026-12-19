import { expect, test, type Page } from '@playwright/test';

const tenant = '00000000-0000-4000-8000-000000000001';
const me = '00000000-0000-4000-8000-0000000000a1';
const sam = '00000000-0000-4000-8000-0000000000a2';
const lee = '00000000-0000-4000-8000-0000000000a3';
const root = '/api/v1/tenants/' + tenant;
const overview = { asOf: '2026-11-30T00:00:00.000Z', spend: [], pendingReview: 0, openAlerts: { count: 0, more: false }, recent: [] };
const inviteCode = 'Synthetic_invite-code_' + 'x'.repeat(21); // 43 characters, like a real code

type Sent = { method: string; path: string; body: unknown };

// A synthetic workspace API. Members and invitations change as the page writes to them.
async function openTeam(page: Page, role: 'owner' | 'admin' | 'reviewer', options: { lastOwner?: boolean; workspaces?: () => object[]; joined?: () => object[] } = {}) {
  const sent: Sent[] = [];
  let members = [
    { id: me, email: role + '@example.test', role, active: true },
    { id: sam, email: 'sam@example.test', role: 'reviewer', active: true },
    { id: lee, email: 'lee@example.test', role: 'owner', active: true },
  ];
  let invitations: object[] = [];
  const workspaces = options.workspaces ?? (() => [{ id: tenant, name: 'Corner Café', role, membershipId: me }]);
  await page.route('**/api/v1/**', async route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const method = request.method();
    const body = request.postData() ? request.postDataJSON() as unknown : null;
    if (method !== 'GET') sent.push({ method, path, body });
    if (path === '/api/v1/tenants') return route.fulfill({ json: { items: workspaces(), nextCursor: null } });
    if (path.endsWith('/dashboard')) return route.fulfill({ json: overview });
    if (path === root + '/members') return route.fulfill({ json: { items: [...members, ...options.joined?.() ?? []], nextCursor: null } });
    if (path === root + '/invitations' && method === 'GET') return route.fulfill({ json: { items: invitations, nextCursor: null } });
    if (path === root + '/invitations') {
      const input = body as { email: string; role: string };
      invitations = [{ id: '00000000-0000-4000-8000-0000000000b1', email: input.email, role: input.role, expiresAt: '2026-12-20T10:00:00.000Z' }];
      return route.fulfill({ status: 201, json: { id: '00000000-0000-4000-8000-0000000000b1', token: inviteCode } });
    }
    if (path.endsWith('/revoke')) { invitations = []; return route.fulfill({ json: { id: '00000000-0000-4000-8000-0000000000b1' } }); }
    if (path.startsWith(root + '/members/')) {
      const change = body as { role: string; active: boolean };
      const target = path.split('/').pop();
      if (options.lastOwner && target === me) return route.fulfill({ status: 409, json: { code: 'last_owner' } });
      members = members.map(member => member.id === target ? { ...member, ...change } : member);
      return route.fulfill({ json: { id: target, ...change } });
    }
    if (path === root + '/deletion') {
      const { confirmName } = body as { confirmName: string };
      return confirmName === 'Corner Café'
        ? route.fulfill({ status: 202, json: { id: tenant, status: 'requested', requestedAt: '2026-12-19T10:00:00.000Z' } })
        : route.fulfill({ status: 422, json: { code: 'name_mismatch' } });
    }
    if (path === '/api/v1/invitations/accept') {
      return (body as { token: string }).token === inviteCode
        ? route.fulfill({ json: { membershipId: '00000000-0000-4000-8000-0000000000c1' } })
        : route.fulfill({ status: 404, json: { code: 'invitation_unavailable' } });
    }
    return route.fulfill({ json: { items: [], nextCursor: null } });
  });
  await page.goto('/invoices');
  await page.getByLabel('Synthetic session token').fill('synthetic-ui-fixture');
  await page.getByRole('button', { name: 'Connect', exact: true }).click();
  await expect(page.getByRole('combobox', { name: 'Workspace', exact: true })).toBeVisible();
  return sent;
}

test('an owner invites a teammate with a one-time code, then revokes it', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 800 });
  const sent = await openTeam(page, 'owner');
  await page.getByText('Team and settings', { exact: true }).click();
  const team = page.getByRole('region', { name: 'Team' });
  await expect(team.getByRole('listitem').filter({ hasText: 'owner@example.test' })).toContainText('You');
  await team.getByLabel('Email to invite').fill('new.cook@example.test');
  await team.getByLabel('Role for the invitation').selectOption('viewer');
  await team.getByRole('button', { name: 'Create invitation' }).click();
  const code = page.getByRole('region', { name: 'Invitation code' });
  await expect(code).toContainText('new.cook@example.test');
  await expect(code.getByRole('textbox', { name: 'Code to send' })).toHaveValue(inviteCode);
  await expect(code).toContainText('works once, for 24 hours');
  expect(sent).toContainEqual({ method: 'POST', path: root + '/invitations', body: { email: 'new.cook@example.test', role: 'viewer' } });
  const pending = team.getByRole('list', { name: 'Waiting invitations' }).getByRole('listitem');
  await expect(pending).toContainText('new.cook@example.test');
  await pending.getByRole('button', { name: 'Revoke' }).click();
  await expect(page.getByRole('status')).toHaveText('Invitation revoked. The code no longer works.');
  await expect(team.getByText('No invitations are waiting.')).toBeVisible();
  // The code is shown once only: it is gone after the next action.
  await expect(code).toBeHidden();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
});

test('an owner changes a role and removes a member, and is told why the last owner must stay', async ({ page }) => {
  const sent = await openTeam(page, 'owner', { lastOwner: true });
  await page.getByText('Team and settings', { exact: true }).click();
  const team = page.getByRole('region', { name: 'Team' });
  const samRow = team.getByRole('listitem').filter({ hasText: 'sam@example.test' });
  await samRow.getByLabel('Role for sam@example.test').selectOption('admin');
  await expect(page.getByRole('status')).toHaveText('sam@example.test is now an admin.');
  await samRow.getByRole('button', { name: 'Remove' }).click();
  await expect(page.getByRole('status')).toHaveText('sam@example.test can no longer open this workspace.');
  await expect(samRow).toContainText('Removed');
  await samRow.getByRole('button', { name: 'Restore access' }).click();
  await expect(samRow).not.toContainText('Removed');
  expect(sent.filter(item => item.path === root + '/members/' + sam).map(item => item.body)).toEqual([
    { role: 'admin', active: true }, { role: 'admin', active: false }, { role: 'admin', active: true }]);
  const mine = team.getByRole('listitem').filter({ hasText: 'owner@example.test' });
  await mine.getByLabel('Role for owner@example.test').selectOption('reviewer');
  await expect(page.locator('p[role="alert"]')).toHaveText('A workspace needs at least one active owner. Make someone else an owner first.');
  await expect(mine.getByLabel('Role for owner@example.test')).toHaveValue('owner');
});

test('an admin cannot change owners or make anyone an owner', async ({ page }) => {
  await openTeam(page, 'admin');
  await page.getByText('Team and settings', { exact: true }).click();
  const team = page.getByRole('region', { name: 'Team' });
  const ownerRow = team.getByRole('listitem').filter({ hasText: 'lee@example.test' });
  await expect(ownerRow).toContainText('Owner');
  await expect(ownerRow.getByRole('combobox')).toHaveCount(0);
  await expect(ownerRow.getByRole('button')).toHaveCount(0);
  await expect(team.getByLabel('Role for sam@example.test').locator('option[value="owner"]')).toHaveCount(0);
  await expect(page.getByRole('region', { name: 'Delete this workspace' })).toHaveCount(0);
});

test('a reviewer sees no team settings but can join another workspace with a code', async ({ page }) => {
  let joined = false;
  const sent = await openTeam(page, 'reviewer', { workspaces: () => [
    { id: tenant, name: 'Corner Café', role: 'reviewer', membershipId: me },
    ...(joined ? [{ id: '00000000-0000-4000-8000-0000000000d1', name: 'Harbour Kitchen', role: 'viewer', membershipId: '00000000-0000-4000-8000-0000000000c1' }] : [])] });
  await expect(page.getByText('Team and settings', { exact: true })).toHaveCount(0);
  const join = page.getByRole('form', { name: 'Join a workspace' });
  await join.getByLabel('Invitation code').fill('not-a-real-code');
  await join.getByRole('button', { name: 'Join workspace' }).click();
  await expect(page.locator('p[role="alert"]')).toContainText('This invitation code does not work for your account.');
  joined = true;
  await join.getByLabel('Invitation code').fill(' ' + inviteCode + ' ');
  await join.getByRole('button', { name: 'Join workspace' }).click();
  await expect(page.getByRole('status')).toHaveText('You joined Harbour Kitchen.');
  await expect(page.getByRole('combobox', { name: 'Workspace', exact: true }).locator('option:checked')).toHaveText('Harbour Kitchen (viewer)');
  await expect(join.getByLabel('Invitation code')).toHaveValue('');
  expect(sent).toContainEqual({ method: 'POST', path: '/api/v1/invitations/accept', body: { token: inviteCode } });
});

test('an owner asks to delete the workspace only after typing its exact name', async ({ page }) => {
  let deleted = false;
  const sent = await openTeam(page, 'owner', { workspaces: () => deleted ? [] : [{ id: tenant, name: 'Corner Café', role: 'owner', membershipId: me }] });
  await page.getByText('Team and settings', { exact: true }).click();
  const danger = page.getByRole('region', { name: 'Delete this workspace' });
  await expect(danger).toContainText('Backups made before the request still hold it until they are deleted.');
  const button = danger.getByRole('button', { name: 'Ask to delete this workspace' });
  await expect(button).toBeDisabled();
  await danger.getByLabel('Type the workspace name to confirm').fill('corner café');
  await expect(button).toBeDisabled();
  await danger.getByLabel('Type the workspace name to confirm').fill('Corner Café');
  deleted = true;
  await button.click();
  await expect(page.getByRole('status')).toHaveText('Deletion requested for Corner Café. It is locked for every member and will be removed.');
  await expect(page.getByText('No workspaces are available for this session.')).toBeVisible();
  expect(sent).toContainEqual({ method: 'POST', path: root + '/deletion', body: { confirmName: 'Corner Café' } });
});

test('reopening team settings shows people who joined meanwhile', async ({ page }) => {
  let joined: object[] = [];
  await openTeam(page, 'owner', { joined: () => joined });
  const summary = page.getByText('Team and settings', { exact: true });
  await summary.click();
  const team = page.getByRole('region', { name: 'Team' });
  await expect(team.getByRole('listitem').filter({ hasText: 'sam@example.test' })).toBeVisible();
  await summary.click();
  joined = [{ id: '00000000-0000-4000-8000-0000000000a9', email: 'new.cook@example.test', role: 'viewer', active: true }];
  await summary.click();
  await expect(team.getByLabel('Role for new.cook@example.test')).toHaveValue('viewer');
});

const exportHeader = 'document_id,approved_revision,invoice_number,invoice_date,supplier,currency,total';

test('an owner downloads every approved invoice as one CSV file', async ({ page }) => {
  await openTeam(page, 'owner');
  const asked: string[] = [];
  await page.route('**/exports/invoices*', route => {
    const url = new URL(route.request().url());
    asked.push(url.search);
    const first = !url.searchParams.has('after');
    return route.fulfill({
      status: 200, contentType: 'text/csv; charset=utf-8',
      headers: first ? { 'X-Next-Cursor': '00000000-0000-4000-8000-0000000000e2' } : {},
      body: exportHeader + '\r\n' + (first
        ? '"00000000-0000-4000-8000-0000000000e1","1","INV-1","2026-11-01","Fresh Farm Foods","USD","63.00"\r\n'
          + '"00000000-0000-4000-8000-0000000000e2","2","INV-2","2026-11-02","Fresh Farm Foods","USD","\'=SUM(1)"\r\n'
        : '"00000000-0000-4000-8000-0000000000e3","1","INV-3","2026-11-03","Harbour Dairy","LKR","1200.00"\r\n'),
    });
  });
  await page.getByText('Team and settings', { exact: true }).click();
  const exports = page.getByRole('region', { name: 'Export approved invoices' });
  const download = page.waitForEvent('download');
  await exports.getByRole('button', { name: 'Download CSV' }).click();
  const file = await download;
  expect(file.suggestedFilename()).toMatch(/^approved-invoices-corner-cafe-\d{4}-\d{2}-\d{2}\.csv$/);
  const raw = await (await import('node:fs/promises')).readFile(await file.path(), 'utf8');
  expect(raw.startsWith('\uFEFF')).toBe(true);
  const text = raw.slice(1);
  expect(text.split('\r\n').filter(line => line === exportHeader)).toHaveLength(1);
  expect(text).toContain('"INV-3"');
  expect(text).toContain('"\'=SUM(1)"');
  await expect(page.getByRole('status')).toHaveText('Downloaded 3 approved invoices.');
  expect(asked).toEqual(['?limit=100', '?limit=100&after=00000000-0000-4000-8000-0000000000e2']);
});

test('with nothing approved, no empty file is downloaded', async ({ page }) => {
  await openTeam(page, 'admin');
  await page.route('**/exports/invoices*', route => route.fulfill({ status: 200, contentType: 'text/csv', body: exportHeader + '\r\n' }));
  let downloads = 0;
  page.on('download', () => { downloads += 1; });
  await page.getByText('Team and settings', { exact: true }).click();
  await page.getByRole('region', { name: 'Export approved invoices' }).getByRole('button', { name: 'Download CSV' }).click();
  await expect(page.getByRole('status')).toHaveText('There are no approved invoices to download yet.');
  expect(downloads).toBe(0);
});
