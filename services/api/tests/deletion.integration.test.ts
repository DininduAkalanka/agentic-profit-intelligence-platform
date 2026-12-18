import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { LightMyRequestResponse } from 'fastify';
import { SignJWT } from 'jose';
import pg from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { LocalSourceStore } from '../src/sources/store.js';
import { pdf } from '../../../tests/fixtures/source-files.js';

// DELETE-01 (docs/06, docs/09): an owner asks for a workspace to be deleted, the workspace locks at once for everyone,
// and the operator's purge removes every row of it and nothing of any other workspace.
const issuer = 'https://deletion.example.test';
const audience = 'authenticated';
const keys = generateKeyPairSync('ec', { namedCurve: 'P-256' });
function databaseUrl(variable: string, role: string) {
  const url = new URL(process.env[variable] ?? '');
  if (url.hostname !== '127.0.0.1' || url.username !== role || url.pathname !== '/profitguard') throw new Error('Disposable harness required');
  return url.href;
}
const fixture = new pg.Pool({ connectionString: databaseUrl('T03_FIXTURE_OWNER_URL', 'profitguard_owner') });
let root: string;
let app: Awaited<ReturnType<typeof createApp>>;
let owner: string, admin: string, reviewer: string, viewer: string, invitee: string, otherOwner: string;
let target: string, other: string, inviteToken: string;
const NAME = 'Deletion target workspace';

async function bearer(email: string) {
  return 'Bearer ' + await new SignJWT({ email, email_verified: true })
    .setSubject(randomUUID()).setIssuer(issuer).setAudience(audience).setExpirationTime('10m')
    .setProtectedHeader({ alg: 'ES256', kid: 'deletion' }).sign(keys.privateKey);
}
function request(method: 'GET' | 'POST' | 'PUT' | 'PATCH', path: string, auth?: string, body?: object | Buffer, key?: string, type?: string) {
  return app.inject({ method, url: '/api/v1' + path, ...(body ? { payload: body } : {}),
    headers: { ...(auth ? { authorization: auth } : {}), ...(key ? { 'idempotency-key': key } : {}), ...(type ? { 'content-type': type } : {}) } });
}
function status(response: LightMyRequestResponse, expected: number) {
  expect(response.statusCode, response.body.slice(0, 200)).toBe(expected);
  return response;
}
const workspace = async (auth: string, name: string) =>
  status(await request('POST', '/tenants', auth, { name, timezone: 'Asia/Colombo', currency: 'USD' }), 201).json<{ id: string }>().id;
async function invite(space: string, email: string, role: 'admin' | 'reviewer' | 'viewer') {
  return status(await request('POST', '/tenants/' + space + '/invitations', owner, { email, role }), 201).json<{ token: string }>().token;
}
const join_ = async (auth: string, token: string) => status(await request('POST', '/invitations/accept', auth, { token }), 200);
const requestDeletion = (auth: string | undefined, body: object = { confirmName: NAME }, space = target) =>
  request('POST', '/tenants/' + space + '/deletion', auth, body);

// Fills a workspace with approved invoices, a price alert and its decision, a duplicate decision, a pack size,
// an uploaded file with its job, and an open invitation, so the purge meets every kind of row.
async function fill(space: string, auth: string, email: string) {
  const path = (p: string) => '/tenants/' + space + p;
  const supplier = status(await request('POST', path('/suppliers'), auth, { name: 'Supplier ' + space.slice(0, 8) }), 201).json<{ id: string }>().id;
  const product = status(await request('POST', path('/products'), auth, { name: 'Rice ' + space.slice(0, 8), baseUnit: 'g' }), 201).json<{ id: string }>().id;
  const draft = (number: string, date: string, total: string) => ({ supplierId: supplier, invoiceNumber: number, date, currency: 'USD',
    freightBasis: 'excluded', headerDiscount: '0.00', fees: '0.00', total,
    lines: [{ productId: product, quantity: '10', unit: 'kg', subtotal: total, lineDiscount: '0.00', discountEligible: true, tax: '0.00', taxTreatment: 'recoverable' }] });
  const save = async (number: string, date: string, total: string) => {
    const id = status(await request('POST', path('/documents'), auth, { mode: 'manual' }, randomUUID()), 201).json<{ documentId: string }>().documentId;
    status(await request('PUT', path('/documents/' + id + '/draft'), auth, { expectedRevision: 1, draft: draft(number, date, total) }), 200);
    return id;
  };
  const approve = (id: string) => request('POST', path('/documents/' + id + '/approve'), auth, { expectedRevision: 2, reason: 'Checked' }, randomUUID());
  const first = await save('DEL-1', '2026-11-01', '100.00');
  status(await approve(first), 200);
  status(await approve(await save('DEL-2', '2026-11-02', '110.00')), 200);
  const [alert] = status(await request('GET', path('/alerts'), auth), 200).json<{ items: { lineId: string; comparison: { baseline: { lineId: string } } }[] }>().items;
  status(await request('PATCH', path('/alerts/' + alert!.lineId), auth,
    { baselineLineId: alert!.comparison.baseline.lineId, expectedVersion: 0, status: 'acknowledged', reason: 'Agreed' }), 200);
  const repeat = await save('DEL-1', '2026-11-01', '100.00');
  status(await approve(repeat), 409);
  status(await request('POST', path('/documents/' + repeat + '/distinct'), auth,
    { expectedRevision: 2, duplicateId: first, duplicateRevision: 2, reason: 'Second delivery' }, randomUUID()), 200);
  status(await request('POST', path('/unit-mappings'), auth,
    { supplierId: supplier, productId: product, label: 'Bag', baseUnitsPerPack: '10000', evidence: 'On the invoice' }), 201);
  const upload = status(await request('POST', path('/documents'), auth, pdf(), randomUUID(), 'application/pdf'), 202)
    .json<{ source: { jobId: string } }>().source.jobId;
  // A model-token reservation for the upload's job, written as the reservation function would (tested in quota.integration).
  await fixture.query("INSERT INTO quota_windows(tenant_id, day, reserved) VALUES ($1, current_date, 100)", [space]);
  await fixture.query('INSERT INTO model_reservations(tenant_id, job_id, operation_id, lease_version, tokens, granted) VALUES ($1, $2, gen_random_uuid(), 1, 100, true)', [space, upload]);
  status(await request('POST', path('/invitations'), auth, { email: 'pending-' + email, role: 'viewer' }), 201);
}

// Rows per table for one workspace, read by the owner login, which every table's policy lets through.
async function rows(space: string) {
  const { rows: tables } = await fixture.query<{ table_name: string }>(`SELECT table_name FROM information_schema.columns
    WHERE table_schema = 'public' AND column_name = 'tenant_id' AND table_name <> 'workspace_deletions' ORDER BY table_name`);
  const counts: Record<string, number> = {};
  for (const { table_name: table } of tables) {
    counts[table] = (await fixture.query<{ n: number }>(`SELECT count(*)::int AS n FROM public.${table} WHERE tenant_id = $1`, [space])).rows[0]!.n;
  }
  counts.organizations = (await fixture.query<{ n: number }>('SELECT count(*)::int AS n FROM public.organizations WHERE id = $1', [space])).rows[0]!.n;
  return counts;
}
const total = (counts: Record<string, number>) => Object.values(counts).reduce((a, b) => a + b, 0);

beforeAll(async () => {
  const marker = process.env.T03_TEST_RUN_ID;
  const { rows: found } = await fixture.query("SELECT shobj_description(oid,'pg_database') AS marker FROM pg_database WHERE datname=current_database()");
  if (!marker?.startsWith('profitguard-test-') || found[0]?.marker !== marker) throw new Error('Fresh harness database required');
  root = await mkdtemp(join(tmpdir(), 'profitguard-deletion-'));
  app = await createApp({ databaseUrl: databaseUrl('T03_TEST_DATABASE_URL', 'profitguard_app'), issuer, audience, poolSize: 4,
    jwks: { keys: [{ ...keys.publicKey.export({ format: 'jwk' }), kid: 'deletion', alg: 'ES256' }] } }, new LocalSourceStore(root));
  await app.init();
  const tokens = await Promise.all(['owner', 'admin', 'reviewer', 'viewer', 'invitee', 'other'].map(name => bearer(name + '@deletion.example.test')));
  [owner, admin, reviewer, viewer, invitee, otherOwner] = tokens as [string, string, string, string, string, string];
  target = await workspace(owner, NAME);
  other = await workspace(otherOwner, 'Deletion bystander workspace');
  await join_(admin, await invite(target, 'admin@deletion.example.test', 'admin'));
  await join_(reviewer, await invite(target, 'reviewer@deletion.example.test', 'reviewer'));
  await join_(viewer, await invite(target, 'viewer@deletion.example.test', 'viewer'));
  inviteToken = await invite(target, 'invitee@deletion.example.test', 'viewer');
  await fill(target, owner, 'target@deletion.example.test');
  await fill(other, otherOwner, 'other@deletion.example.test');
}, 60_000);

afterAll(async () => {
  await app?.close();
  await fixture.end();
  if (root) await rm(root, { recursive: true, force: true });
});

it('lets only the owner ask for deletion, and only with the exact workspace name', async () => {
  const before = await rows(target);
  // Every table holds rows of this workspace, so the purge below meets every kind of row.
  expect(Object.entries(before).filter(([, n]) => n === 0).map(([table]) => table)).toEqual([]);
  status(await requestDeletion(undefined), 401);
  status(await requestDeletion(otherOwner), 404);
  for (const auth of [admin, reviewer, viewer]) expect(status(await requestDeletion(auth), 403).json()).toMatchObject({ code: 'role_denied' });
  for (const body of [{}, { confirmName: 'deletion target workspace' }, { confirmName: NAME + ' ' + 'x' }, { confirmName: NAME, extra: 1 }]) {
    status(await requestDeletion(owner, body), 422);
  }
  // Nothing above changed anything.
  expect(await rows(target)).toEqual(before);
  status(await request('GET', '/tenants/' + target + '/suppliers', viewer), 200);
}, 30_000);

it('locks the workspace for every member at once and leaves other workspaces alone', async () => {
  const before = await rows(target);
  const accepted = status(await requestDeletion(owner, { confirmName: '  ' + NAME + ' ' }), 202).json<{ id: string; status: string; requestedAt: string }>();
  expect(accepted).toMatchObject({ id: target, status: 'requested' });
  expect(Date.parse(accepted.requestedAt)).toBeGreaterThan(Date.now() - 60_000);

  for (const auth of [owner, admin, reviewer, viewer]) {
    for (const path of ['/suppliers', '/documents', '/price-observations', '/alerts', '/dashboard', '/members']) {
      expect(status(await request('GET', '/tenants/' + target + path, auth), 404).json()).toMatchObject({ code: 'workspace_unavailable' });
    }
    expect(status(await request('GET', '/tenants', auth), 200).json<{ items: { id: string }[] }>().items.map(item => item.id)).not.toContain(target);
  }
  status(await request('POST', '/tenants/' + target + '/suppliers', owner, { name: 'Too late' }), 404);
  status(await requestDeletion(owner), 404);
  // Invitations still open at the request can no longer be used.
  status(await request('POST', '/invitations/accept', invitee, { token: inviteToken }), 404);

  // The rows stay until the operator purges them; the open invitations were revoked and the request was audited.
  expect(await rows(target)).toEqual({ ...before, audit_events: (before.audit_events ?? 0) + 1 });
  const { rows: revoked } = await fixture.query("SELECT count(*)::int AS open FROM invitations WHERE tenant_id = $1 AND accepted_at IS NULL AND revoked_at IS NULL", [target]);
  expect(revoked).toEqual([{ open: 0 }]);
  // No job of the locked workspace can be claimed or read any more.
  const { rows: jobs } = await fixture.query('SELECT state, lease_hash FROM jobs WHERE tenant_id = $1', [target]);
  expect(jobs).toEqual([{ state: 'failed', lease_hash: null }]);
  const { rows: [record] } = await fixture.query('SELECT requested_at, completed_at FROM workspace_deletions WHERE tenant_id = $1', [target]);
  expect(record).toMatchObject({ completed_at: null });
  status(await request('GET', '/tenants/' + other + '/suppliers', otherOwner), 200);
  expect(status(await request('GET', '/tenants', otherOwner), 200).json<{ items: { id: string }[] }>().items.map(item => item.id)).toEqual([other]);
}, 30_000);

it('purges every row of the workspace and nothing of any other, and only for the operator', async () => {
  const kept = await rows(other), gone = total(await rows(target));
  // The application can neither run the purge nor read the deletion records.
  const app_ = new pg.Client({ connectionString: databaseUrl('T03_TEST_DATABASE_URL', 'profitguard_app') });
  await app_.connect();
  try {
    await expect(app_.query('SELECT guard.purge_workspace($1)', [target])).rejects.toMatchObject({ code: '42501' });
    await expect(app_.query('SELECT * FROM workspace_deletions')).rejects.toMatchObject({ code: '42501' });
    // From another workspace the lock check reveals nothing: the target looks the same as any other id.
    await app_.query("SELECT set_config('profitguard.tenant', $1, false)", [other]);
    const { rows: probe } = await app_.query('SELECT guard.workspace_open($1) AS target, guard.workspace_open($2) AS unknown, guard.workspace_open($3) AS own', [target, randomUUID(), other]);
    expect(probe).toEqual([{ target: true, unknown: true, own: true }]);
  } finally {
    await app_.end();
  }
  // A workspace nobody asked to delete is refused.
  await expect(fixture.query('SELECT guard.purge_workspace($1)', [other])).rejects.toMatchObject({ code: 'P0001' });

  const { rows: [result] } = await fixture.query<{ purged: number }>('SELECT guard.purge_workspace($1) AS purged', [target]);
  expect(result!.purged).toBe(gone);
  expect(Object.entries(await rows(target)).filter(([, n]) => n > 0)).toEqual([]);
  expect(await rows(other)).toEqual(kept);
  const { rows: [record] } = await fixture.query('SELECT rows_deleted, completed_at FROM workspace_deletions WHERE tenant_id = $1', [target]);
  expect(record).toMatchObject({ rows_deleted: gone });
  expect(record.completed_at).toBeInstanceOf(Date);
  // A second purge finds nothing to do and says so.
  await expect(fixture.query('SELECT guard.purge_workspace($1)', [target])).rejects.toMatchObject({ code: 'P0001' });
  status(await request('GET', '/tenants/' + other + '/price-observations', otherOwner), 200);
}, 30_000);
