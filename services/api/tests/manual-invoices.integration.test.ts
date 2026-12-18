import { generateKeyPairSync, randomUUID } from 'node:crypto';
import type { LightMyRequestResponse } from 'fastify';
import { SignJWT } from 'jose';
import pg from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createApp } from '../src/app.js';

const issuer = 'https://manual-review.example.test';
const audience = 'authenticated';
const keys = generateKeyPairSync('ec', { namedCurve: 'P-256' });

function databaseUrl(variable: string, role: string) {
  const url = new URL(process.env[variable] ?? '');
  if (url.hostname !== '127.0.0.1' || url.username !== role || url.pathname !== '/profitguard') {
    throw new Error('Disposable harness required');
  }
  return url.href;
}

const fixture = new pg.Pool({ connectionString: databaseUrl('T03_FIXTURE_OWNER_URL', 'profitguard_owner') });
let app: Awaited<ReturnType<typeof createApp>>;
let owner: string, reviewer: string, viewer: string, foreignOwner: string, tenant: string, foreignTenant: string;
const reviewerSubject = randomUUID();

async function bearer(email: string, subject = randomUUID()) {
  return 'Bearer ' + await new SignJWT({ email, email_verified: true, role: 'owner' })
    .setSubject(subject).setIssuer(issuer).setAudience(audience).setExpirationTime('10m')
    .setProtectedHeader({ alg: 'ES256', kid: 'manual-review' }).sign(keys.privateKey);
}

function request(method: 'GET' | 'POST' | 'PUT' | 'PATCH', path: string, auth?: string, body?: object, key?: string) {
  return app.inject({
    method, url: '/api/v1' + path,
    headers: { ...(auth ? { authorization: auth } : {}), ...(key ? { 'idempotency-key': key } : {}) },
    ...(body ? { payload: body } : {}),
  });
}

function status(response: LightMyRequestResponse, expected: number) {
  expect(response.statusCode).toBe(expected);
  return response;
}

function route(path: string, workspace = tenant) {
  return '/tenants/' + workspace + path;
}

async function workspace(auth: string, name: string) {
  return status(await request('POST', '/tenants', auth, { name, timezone: 'Asia/Colombo', currency: 'USD' }), 201)
    .json<{ id: string }>().id;
}

async function membership(auth: string, email: string, role: 'admin' | 'reviewer' | 'viewer') {
  const { token } = status(await request('POST', route('/invitations'), owner, { email, role }), 201).json<{ token: string }>();
  return status(await request('POST', '/invitations/accept', auth, { token }), 200)
    .json<{ membershipId: string }>().membershipId;
}

async function startDraft(auth = reviewer) {
  return status(await request('POST', route('/documents'), auth, { mode: 'manual' }, randomUUID()), 201)
    .json<{ documentId: string }>().documentId;
}

async function purchase(number: string, auth = reviewer, workspaceId = tenant) {
  const supplier = status(await request('POST', route('/suppliers', workspaceId), auth, { name: 'Synthetic supplier ' + number }), 201)
    .json<{ id: string }>();
  const product = status(await request('POST', route('/products', workspaceId), auth, { name: 'Synthetic rice ' + number, baseUnit: 'g' }), 201)
    .json<{ id: string }>();
  return {
    supplierId: supplier.id, invoiceNumber: number, date: '2026-11-01', currency: 'USD',
    freightBasis: 'excluded', headerDiscount: '1.00', fees: '0.00', total: '24.00',
    lines: [{ productId: product.id, quantity: '2', unit: 'kg', subtotal: '24.00', lineDiscount: '1.00',
      discountEligible: true, tax: '2.00', taxTreatment: 'recoverable' }],
  };
}

function documentPath(documentId: string) {
  return route('/documents/' + documentId);
}

beforeAll(async () => {
  const marker = process.env.T03_TEST_RUN_ID;
  const { rows } = await fixture.query("SELECT shobj_description(oid,'pg_database') AS marker FROM pg_database WHERE datname=current_database()");
  if (!marker?.startsWith('profitguard-test-') || rows[0]?.marker !== marker) throw new Error('Fresh harness database required');
  app = await createApp({
    databaseUrl: databaseUrl('T03_TEST_DATABASE_URL', 'profitguard_app'), issuer, audience, poolSize: 4,
    jwks: { keys: [{ ...keys.publicKey.export({ format: 'jwk' }), kid: 'manual-review', alg: 'ES256' }] },
  });
  await app.init();
  const reviewerEmail = 'invoice-reviewer@example.test', viewerEmail = 'invoice-viewer@example.test';
  owner = await bearer('invoice-owner@example.test');
  reviewer = await bearer(reviewerEmail, reviewerSubject);
  viewer = await bearer(viewerEmail);
  foreignOwner = await bearer('foreign-invoice-owner@example.test');
  tenant = await workspace(owner, 'Manual invoice workspace');
  foreignTenant = await workspace(foreignOwner, 'Independent invoice workspace');
  await membership(reviewer, reviewerEmail, 'reviewer');
  await membership(viewer, viewerEmail, 'viewer');
});

afterAll(async () => {
  await app?.close();
  await fixture.end();
});

it('authenticates manual intake and creates only one initial draft for concurrent replay', async () => {
  const path = route('/documents');
  const key = randomUUID();
  const body = { mode: 'manual' };
  status(await request('POST', path, undefined, body, key), 401);
  status(await request('POST', path, viewer, body, key), 403);
  status(await request('POST', path, foreignOwner, body, key), 404);
  status(await request('POST', path, reviewer, { ...body, tenantId: foreignTenant }, key), 422);
  status(await request('POST', path, reviewer, body), 422);
  const responses = await Promise.all([request('POST', path, reviewer, body, key), request('POST', path, reviewer, body, key)]);
  expect(responses.map(response => response.statusCode).sort()).toEqual([200, 201]);
  const first = responses[0].json<{ documentId: string }>();
  expect(first).toEqual({ documentId: expect.any(String), revision: 1, state: 'needs_review' });
  expect(responses[1].json()).toEqual(first);
  const listing = status(await request('GET', path, reviewer), 200);
  expect(listing.headers['cache-control']).toContain('no-store');
  expect(listing.json<{ items: { documentId: string }[] }>().items.filter(item => item.documentId === first.documentId)).toHaveLength(1);
  const draft = documentPath(first.documentId) + '/draft';
  status(await request('GET', draft, viewer), 403);
  status(await request('GET', draft, foreignOwner), 404);
  status(await request('GET', route('/documents/' + first.documentId + '/draft', foreignTenant), foreignOwner), 404);
  expect(status(await request('GET', draft, reviewer), 200).json()).toMatchObject({ revision: 1, state: 'needs_review', approvedRevision: null });
});

// SEC-02 (docs/10): a viewer's approval is refused and changes nothing; the same key then works for a reviewer.
it('blocks unreconciled totals, persists exact normalized values and atomically replaces an approval', async () => {
  const documentId = await startDraft();
  const path = documentPath(documentId);
  const draft = await purchase('PUR-AMEND');
  const first = status(await request('PUT', path + '/draft', reviewer, { expectedRevision: 1, draft: { ...draft, total: '23.98' } }), 200);
  expect(first.json()).toMatchObject({ revision: 2, validation: { reason: 'total_mismatch', difference: '0.02' } });
  const unreconciled = status(await request('POST', path + '/approve', reviewer, { expectedRevision: 2, reason: 'Reviewed totals' }, randomUUID()), 422);
  expect(unreconciled.json()).toMatchObject({ code: 'total_mismatch' });
  const { rows: none } = await fixture.query('SELECT invoice_id FROM invoice_revisions WHERE tenant_id=$1 AND supplier_id=$2', [tenant, draft.supplierId]);
  expect(none).toHaveLength(0);
  status(await request('PUT', path + '/draft', reviewer, { expectedRevision: 1, draft }), 409);
  const edited = status(await request('PUT', path + '/draft', reviewer, { expectedRevision: 2, draft: { ...draft, total: '23.99' } }), 200);
  expect(edited.json()).toMatchObject({ revision: 3, validation: { reason: null, difference: '0.01' } });
  const decision = { expectedRevision: 3, reason: 'Disclosed one cent reconciliation difference' };
  const key = randomUUID();
  status(await request('POST', path + '/approve', viewer, decision, key), 403);
  const approved = status(await request('POST', path + '/approve', reviewer, decision, key), 200).json();
  expect(approved).toMatchObject({ documentId, revision: 3, approvedRevision: 3, state: 'approved' });
  expect(status(await request('POST', path + '/approve', reviewer, decision, key), 200).json()).toEqual(approved);
  status(await request('POST', path + '/approve', reviewer, { ...decision, reason: 'Changed request' }, key), 409);
  const { rows: original } = await fixture.query(`
    SELECT r.invoice_id, r.revision, l.net_cost::text, l.base_quantity::text
    FROM invoice_revisions r JOIN invoice_lines l ON l.tenant_id=r.tenant_id AND l.revision_id=r.id
    WHERE r.tenant_id=$1 AND r.supplier_id=$2 ORDER BY r.revision`, [tenant, draft.supplierId]);
  expect(original).toEqual([{ invoice_id: documentId, revision: 3, net_cost: '22.00', base_quantity: '2000.000000' }]);
  const amend = route('/invoices/' + documentId + '/amend');
  status(await request('POST', amend, reviewer, { expectedApprovedRevision: 2, reason: 'Stale amendment' }, randomUUID()), 409);
  const amended = status(await request('POST', amend, reviewer, { expectedApprovedRevision: 3, reason: 'Correct invoice reference' }, randomUUID()), 200);
  expect(amended.json()).toMatchObject({ documentId, revision: 4, approvedRevision: 3, state: 'needs_review' });
  const replacement = { ...draft, invoiceNumber: 'PUR-AMENDED' };
  status(await request('PUT', path + '/draft', reviewer, { expectedRevision: 4, draft: replacement }), 200);
  const replaced = status(await request('POST', path + '/approve', reviewer, { expectedRevision: 5, reason: 'Verified correction' }, randomUUID()), 200);
  expect(replaced.json()).toMatchObject({ documentId, revision: 5, approvedRevision: 5, state: 'approved' });
  const { rows: history } = await fixture.query('SELECT revision FROM invoice_revisions WHERE tenant_id=$1 AND invoice_id=$2 ORDER BY revision',
    [tenant, documentId]);
  expect(history).toEqual([{ revision: 3 }, { revision: 5 }]);
  const { rows: events } = await fixture.query(`
    SELECT actor_subject, details FROM audit_events WHERE tenant_id=$1 AND target_id=$2 AND action='manual_approved'
    ORDER BY (details->>'revision')::integer`, [tenant, documentId]);
  expect(events).toEqual([
    { actor_subject: reviewerSubject, details: { revision: 3, reason: decision.reason } },
    { actor_subject: reviewerSubject, details: { revision: 5, reason: 'Verified correction' } },
  ]);
});

it('isolates tenant catalog references and never posts a rejected draft', async () => {
  const documentId = await startDraft();
  const path = documentPath(documentId);
  const draft = await purchase('PUR-REJECT');
  const foreignDraft = await purchase('PUR-FOREIGN', foreignOwner, foreignTenant);
  status(await request('POST', path + '/reject', viewer, { expectedRevision: 1, reason: 'Unauthorized' }, randomUUID()), 403);
  const foreignProductDraft = { ...draft, lines: [{ ...draft.lines[0]!, productId: foreignDraft.lines[0]!.productId }] };
  const foreign = status(await request('PUT', path + '/draft', reviewer, { expectedRevision: 1, draft: foreignProductDraft }), 200);
  expect(foreign.json()).toMatchObject({ revision: 2, validation: { reason: 'product_unavailable' } });
  const denied = status(await request('POST', path + '/approve', reviewer,
    { expectedRevision: 2, reason: 'Checked catalog' }, randomUUID()), 422);
  expect(denied.json()).toMatchObject({ code: 'product_unavailable' });
  const unknownProductDraft = { ...draft, lines: [{ ...draft.lines[0]!, productId: randomUUID() }] };
  const unknown = status(await request('PUT', path + '/draft', reviewer, { expectedRevision: 2, draft: unknownProductDraft }), 200);
  expect(unknown.json().validation).toEqual(foreign.json().validation);
  const packWithoutMapping = { ...draft, lines: [{ ...draft.lines[0]!, unit: 'pack' }] };
  const saved = status(await request('PUT', path + '/draft', reviewer, { expectedRevision: 3, draft: packWithoutMapping }), 200);
  expect(saved.json()).toMatchObject({ revision: 4, validation: { reason: 'unknown_pack' } });
  const reject = { expectedRevision: 4, reason: 'Incomplete supporting information' };
  status(await request('POST', path + '/approve', reviewer, reject, randomUUID()), 422);
  const key = randomUUID();
  const rejected = status(await request('POST', path + '/reject', reviewer, reject, key), 200).json();
  expect(rejected).toMatchObject({ documentId, revision: 4, approvedRevision: null, state: 'rejected' });
  expect(status(await request('POST', path + '/reject', reviewer, reject, key), 200).json()).toEqual(rejected);
  status(await request('POST', path + '/approve', reviewer, reject, randomUUID()), 409);
  expect((await fixture.query('SELECT id FROM invoice_revisions WHERE tenant_id=$1 AND supplier_id=$2', [tenant, draft.supplierId])).rowCount).toBe(0);
});

// REV-01 (docs/10): two reviewers approve the same revision at once; exactly one approval is recorded.
it('commits exactly one approval when distinct keys compete for the same revision', async () => {
  const documentId = await startDraft();
  const path = documentPath(documentId);
  const purchaseDraft = await purchase('PUR-RACE');
  const { rows: mapping } = await fixture.query(`
    INSERT INTO unit_mappings(tenant_id,supplier_id,product_id,approved_by,base_units_per_pack,version)
    SELECT $1,$2,$3,id,'500.125',1 FROM memberships WHERE tenant_id=$1 AND issuer=$4 AND subject=$5 RETURNING id
  `, [tenant, purchaseDraft.supplierId, purchaseDraft.lines[0]!.productId, issuer, reviewerSubject]);
  const pack = { ...purchaseDraft.lines[0]!, unit: 'pack', mappingId: mapping[0].id };
  const draft = { ...purchaseDraft, lines: [pack] };
  status(await request('PUT', path + '/draft', reviewer,
    { expectedRevision: 1, draft: { ...draft, lines: [{ ...pack, factor: '9999' }] } }), 422);
  status(await request('PUT', path + '/draft', reviewer, { expectedRevision: 1, draft }), 200);
  const payload = { expectedRevision: 2, reason: 'Verified synthetic totals' };
  const responses = await Promise.all([reviewer, owner].map(auth => request('POST', path + '/approve', auth, payload, randomUUID())));
  expect(responses.map(response => response.statusCode).sort()).toEqual([200, 409]);
  const duplicate = documentPath(await startDraft());
  status(await request('PUT', duplicate + '/draft', reviewer, { expectedRevision: 1, draft }), 200);
  status(await request('POST', duplicate + '/approve', reviewer, payload, randomUUID()), 409);
  const { rows } = await fixture.query(`
    SELECT r.revision, l.base_quantity::text, l.mapping_id FROM invoice_revisions r
    JOIN invoice_lines l ON l.tenant_id=r.tenant_id AND l.revision_id=r.id
    WHERE r.tenant_id=$1 AND r.supplier_id=$2
  `, [tenant, draft.supplierId]);
  expect(rows).toEqual([{ revision: 2, base_quantity: '1000.250000', mapping_id: mapping[0].id }]);
});

it('limits CSV downloads to current owners and admins and audits only authorized pages', async () => {
  const path = route('/exports/invoices');
  const count = async () => (await fixture.query<{ count: number }>(
    "SELECT count(*)::int AS count FROM audit_events WHERE tenant_id=$1 AND action='invoice_export_page'", [tenant])).rows[0]!.count;
  const before = await count();
  status(await request('GET', path), 401);
  status(await request('GET', path, foreignOwner), 404);
  status(await request('GET', path, viewer), 403);
  status(await request('GET', path, reviewer), 403);
  status(await request('GET', path + '?limit=101', owner), 422);
  expect(await count()).toBe(before);
  const adminEmail = 'export-admin@example.test';
  const admin = await bearer(adminEmail);
  const membershipId = await membership(admin, adminEmail, 'admin');
  const result = status(await request('GET', path, admin), 200);
  expect(result.headers['content-type']).toMatch(/^text\/csv;\s*charset=utf-8$/i);
  expect(result.headers['cache-control']).toContain('no-store');
  expect(result.headers['content-disposition']).toBe('attachment; filename="approved-invoices.csv"');
  expect(result.headers['x-content-type-options']).toBe('nosniff');
  status(await request('PATCH', route('/members/' + membershipId), owner, { role: 'admin', active: false }), 200);
  status(await request('GET', path, admin), 404);
  expect(await count()).toBe(before + 1);
});

it('exports exact active snapshots as spreadsheet-safe CSV with bounded cursor pages', async () => {
  const scope = await workspace(owner, 'CSV fixtures');
  const root = route('/documents', scope);
  const path = route('/exports/invoices', scope);
  const header = 'document_id,approved_revision,invoice_number,invoice_date,supplier,currency,total\r\n';
  const page = (query = '') => request('GET', path + query, owner);
  const empty = status(await page(), 200);
  expect(empty.body).toBe(header);
  expect(empty.headers['x-next-cursor']).toBeUndefined();

  async function create() {
    return status(await request('POST', root, owner, { mode: 'manual' }, randomUUID()), 201).json<{ documentId: string }>().documentId;
  }
  async function approve(id: string, revision: number) {
    status(await request('POST', root + '/' + id + '/approve', owner, { expectedRevision: revision, reason: 'Checked synthetic source' }, randomUUID()), 200);
  }
  const draft = { ...await purchase('export', owner, scope), fees: '99999999999900.00', total: '99999999999924.01', invoiceNumber: '=1+1,"quoted"' };
  const id = await create();
  const record = root + '/' + id;
  status(await request('PUT', record + '/draft', owner, { expectedRevision: 1, draft }), 200);
  expect((await page()).body).toBe(header);
  await approve(id, 2);
  const row = '"' + id + '","2","\'=1+1,""quoted""","2026-11-01","Synthetic supplier export","USD","99999999999924.01"\r\n';
  expect((await page()).body).toBe(header + row);
  const amend = () => request('POST', route('/invoices/' + id + '/amend', scope), owner,
    { expectedApprovedRevision: 2, reason: 'Review amendment' }, randomUUID());
  status(await amend(), 200);
  status(await request('PUT', record + '/draft', owner, { expectedRevision: 3, draft: { ...draft, invoiceNumber: 'UNAPPROVED' } }), 200);
  expect((await page()).body).toBe(header + row);
  status(await request('POST', record + '/reject', owner, { expectedRevision: 4, reason: 'Keep original' }, randomUUID()), 200);
  expect((await page()).body).toBe(header + row);
  status(await amend(), 200);
  status(await request('PUT', record + '/draft', owner, { expectedRevision: 5, draft: { ...draft, invoiceNumber: '0007' } }), 200);
  await approve(id, 6);
  expect((await page()).body).toBe(header + '"' + id + '","6","0007","2026-11-01","Synthetic supplier export","USD","99999999999924.01"\r\n');
  const second = await create();
  status(await request('PUT', root + '/' + second + '/draft', owner, { expectedRevision: 1, draft: { ...draft, invoiceNumber: '0008' } }), 200);
  await approve(second, 2);
  const sorted = [id, second].sort();
  const firstPage = status(await page('?limit=1'), 200);
  expect(firstPage.body.split('\r\n')).toHaveLength(3);
  expect(firstPage.body).toContain(sorted[0]);
  expect(firstPage.headers['x-next-cursor']).toBe(sorted[0]);
  const last = status(await page('?limit=1&after=' + sorted[0]), 200);
  expect(last.body.split('\r\n')).toHaveLength(3);
  expect(last.body).toContain(sorted[1]);
  expect(last.headers['x-next-cursor']).toBeUndefined();
});

it('allows each supplier and product name once per workspace so one invoice has one supplier record', async () => {
  const scope = await workspace(owner, 'Catalog names');
  const suppliers = route('/suppliers', scope), products = route('/products', scope);
  const supplier = (name: string, auth = owner) => request('POST', suppliers, auth, { name });
  const conflict = (response: LightMyRequestResponse, code: string) =>
    expect(status(response, 409).json()).toMatchObject({ status: 409, code, retryable: false });
  const { id } = status(await supplier('Café Acme Foods'), 201).json<{ id: string }>();
  for (const name of ['Café Acme Foods', 'CAFÉ ACME FOODS', '  café   acme foods ', 'Cafe\u0301 Acme Foods',
    'Café\u00a0Acme\u3000Foods', 'Ｃafé Acme Foods', 'Café Ac\u200bme Foods']) {
    conflict(await supplier(name), 'duplicate_supplier');
  }
  for (const name of ['Cafe Acme Foods', 'Café Acme Foods Ltd', 'Café Acme-Foods', 'කඩේ', 'කඩා', '\ufdfa'.repeat(120)]) {
    status(await supplier(name), 201);
  }
  const listed = status(await request('GET', suppliers, owner), 200).json<{ items: { id: string; name: string }[] }>().items;
  expect(listed).toHaveLength(7);
  expect(listed.find(item => item.id === id)?.name).toBe('Café Acme Foods');

  status(await request('POST', products, owner, { name: 'Rice', baseUnit: 'kg' }), 201);
  for (const baseUnit of ['kg', 'g']) {
    conflict(await request('POST', products, owner, { name: ' RICE', baseUnit }), 'duplicate_product');
  }
  status(await supplier('Rice'), 201);
  status(await request('POST', route('/suppliers', foreignTenant), foreignOwner, { name: 'Café Acme Foods' }), 201);
  status(await supplier('Café Acme Foods', foreignOwner), 404);

  const shared = 'Catalog access ' + randomUUID();
  status(await request('POST', route('/suppliers'), owner, { name: shared }), 201);
  status(await request('POST', route('/suppliers'), viewer, { name: shared }), 403);
  const racing = await Promise.all(['Racing', 'racing', 'RACING'].map(name => supplier(name)));
  expect(racing.map(response => response.statusCode).sort()).toEqual([201, 409, 409]);
  await expect(fixture.query('INSERT INTO suppliers(tenant_id,name) VALUES($1,$2)', [scope, 'racing'])).rejects.toMatchObject({ code: '23505' });
  await expect(fixture.query('UPDATE products SET name=$2 WHERE tenant_id=$1 RETURNING id', [scope, 'RICE'])).resolves.toMatchObject({ rowCount: 1 });
});

it('enforces immutable draft snapshots and removes review access after membership revocation', async () => {
  const email = 'revoked-invoice-reviewer@example.test', subject = randomUUID();
  const member = await bearer(email, subject);
  const membershipId = await membership(member, email, 'reviewer');
  const documentId = await startDraft(member);
  const path = documentPath(documentId);
  const draft = await purchase('PUR-REVOKED', member);
  status(await request('PUT', path + '/draft', member, { expectedRevision: 1, draft }), 200);

  const client = new pg.Client({ connectionString: databaseUrl('T03_TEST_DATABASE_URL', 'profitguard_app') });
  await client.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT set_config('profitguard.tenant',$1,true), set_config('profitguard.issuer',$2,true), set_config('profitguard.subject',$3,true)",
      [tenant, issuer, subject]);
    expect((await client.query('SELECT id FROM manual_drafts WHERE document_id=$1 AND revision=2', [documentId])).rowCount).toBe(1);
    await expect(client.query('UPDATE manual_drafts SET payload=NULL WHERE document_id=$1 AND revision=2', [documentId]))
      .rejects.toMatchObject({ code: '42501' });
  } finally {
    await client.query('ROLLBACK');
    await client.end();
  }

  status(await request('PATCH', route('/members/' + membershipId), owner, { role: 'reviewer', active: false }), 200);
  status(await request('PUT', path + '/draft', member, { expectedRevision: 2, draft }), 404);
  status(await request('POST', path + '/approve', member, { expectedRevision: 2, reason: 'Former reviewer' }, randomUUID()), 404);
  expect(status(await request('GET', path + '/draft', owner), 200).json())
    .toMatchObject({ revision: 2, state: 'needs_review', approvedRevision: null, draft });
});

it('keeps showing the active approval after its amendment is rejected', async () => {
  const draft = await purchase('KEEP-1');
  const documentId = await startDraft();
  const path = documentPath(documentId);
  const reason = 'Synthetic check';
  status(await request('PUT', path + '/draft', reviewer, { expectedRevision: 1, draft }), 200);
  status(await request('POST', path + '/approve', reviewer, { expectedRevision: 2, reason }, randomUUID()), 200);
  status(await request('POST', route('/invoices/' + documentId + '/amend'), reviewer, { expectedApprovedRevision: 2, reason }, randomUUID()), 200);
  const changed = { ...draft, invoiceNumber: 'WRONG-1', total: '99.00' };
  const pending = status(await request('PUT', path + '/draft', reviewer, { expectedRevision: 3, draft: changed }), 200).json();
  expect(pending).toMatchObject({ state: 'needs_review', invoiceNumber: 'WRONG-1', approvedDraft: { invoiceNumber: 'KEEP-1', total: '24.00' } });
  const rejected = status(await request('POST', path + '/reject', reviewer, { expectedRevision: 4, reason }, randomUUID()), 200).json();
  expect(rejected).toMatchObject({ state: 'rejected', revision: 4, approvedRevision: 2, invoiceNumber: 'KEEP-1',
    draft: { invoiceNumber: 'WRONG-1', total: '99.00' }, approvedDraft: { invoiceNumber: 'KEEP-1', total: '24.00' } });
  expect(status(await request('GET', path + '/draft', reviewer), 200).json()).toEqual(rejected);
  const { items } = status(await request('GET', route('/documents'), reviewer), 200).json<{ items: { documentId: string }[] }>();
  expect(items.find(item => item.documentId === documentId)).toMatchObject({ state: 'rejected', approvedRevision: 2, invoiceNumber: 'KEEP-1' });
  expect((await fixture.query('SELECT invoice_number FROM manual_documents WHERE id=$1', [documentId])).rows).toEqual([{ invoice_number: 'WRONG-1' }]);
});

it('replays a decision saved before the active approval was part of the response', async () => {
  const documentId = await startDraft();
  const body = { expectedRevision: 1, reason: 'Synthetic check' };
  const key = randomUUID();
  status(await request('POST', documentPath(documentId) + '/reject', reviewer, body, key), 200);
  await fixture.query("UPDATE manual_receipts SET response = response - 'approvedDraft' WHERE key=$1", [key]);
  expect(status(await request('POST', documentPath(documentId) + '/reject', reviewer, body, key), 200).json()).toMatchObject({ state: 'rejected', approvedDraft: null });
});

it('lists invoices newest first across pages, including equal times', async () => {
  const scope = await workspace(foreignOwner, 'Ordered workspace');
  const client = await fixture.connect();
  try {
    await client.query('BEGIN');
    await client.query(`WITH added AS (INSERT INTO manual_documents(tenant_id,created_at)
      SELECT $1, timestamptz '2026-12-01T00:00:00Z' + (n / 90) * interval '1 minute' FROM generate_series(1,205) n RETURNING id)
      INSERT INTO manual_drafts(tenant_id,document_id,revision) SELECT $1, id, 1 FROM added`, [scope]);
    await client.query('COMMIT');
  } finally { client.release(); }
  const latest = status(await request('POST', route('/documents', scope), foreignOwner, { mode: 'manual' }, randomUUID()), 201).json<{ documentId: string }>().documentId;
  const seen: string[] = [];
  let after: string | null = '';
  while (after !== null) {
    const page: { items: { documentId: string }[]; nextCursor: string | null } = status(await request('GET', route('/documents' + (after && '?after=' + after), scope), foreignOwner), 200).json();
    seen.push(...page.items.map(item => item.documentId));
    after = page.nextCursor;
  }
  const expected = (await fixture.query<{ id: string }>('SELECT id FROM manual_documents WHERE tenant_id=$1 ORDER BY created_at DESC, id DESC', [scope])).rows.map(row => row.id);
  expect(seen[0]).toBe(latest);
  expect(seen).toEqual(expected);
  const own = await startDraft();
  for (const cursor of [own, randomUUID()]) {
    expect(status(await request('GET', route('/documents?after=' + cursor, scope), foreignOwner), 422).json().code).toBe('invalid_cursor');
  }
});

it('keeps the approver, amounts and tax basis with each approved invoice', async () => {
  const draft = await purchase('DETAIL-1');
  const product = draft.lines[0]!.productId;
  const { rows: [mapping] } = await fixture.query(`
    INSERT INTO unit_mappings(tenant_id,supplier_id,product_id,approved_by,base_units_per_pack,version)
    SELECT $1,$2,$3,id,'500',1 FROM memberships WHERE tenant_id=$1 AND subject=$4 RETURNING id, approved_by`,
  [tenant, draft.supplierId, product, reviewerSubject]);
  const lines = [
    { ...draft.lines[0]!, subtotal: '10.00', lineDiscount: '0.50', tax: '1.00', taxTreatment: 'nonrecoverable' },
    { ...draft.lines[0]!, unit: 'pack', mappingId: mapping.id, quantity: '3', subtotal: '20', lineDiscount: '0', tax: '2.00' },
  ];
  const documentId = await startDraft();
  const path = documentPath(documentId);
  status(await request('PUT', path + '/draft', reviewer, { expectedRevision: 1, draft: { ...draft, lines, fees: '1.5', total: '33.00' } }), 200);
  status(await request('POST', path + '/approve', reviewer, { expectedRevision: 2, reason: 'Matched the source' }, randomUUID()), 200);
  const { rows: [saved] } = await fixture.query(`SELECT invoice_number, total::text, header_discount::text, fees::text, freight_basis, approved_by, reason,
    approved_at = (SELECT created_at FROM audit_events e WHERE e.target_id=invoice_id AND action='manual_approved') AS timed
    FROM invoice_revisions WHERE invoice_id=$1`, [documentId]);
  expect(saved).toEqual({ invoice_number: 'DETAIL-1', total: '33.00', header_discount: '1.00', fees: '1.50', freight_basis: 'excluded',
    approved_by: mapping.approved_by, reason: 'Matched the source', timed: true });
  const { rows } = await fixture.query(`SELECT position, quantity::text, unit, base_unit, base_quantity::text, subtotal::text, line_discount::text,
    allocated_discount::text, discount_eligible, tax::text, tax_treatment, net_cost::text, mapping_id
    FROM invoice_lines l JOIN invoice_revisions r ON r.id=l.revision_id WHERE r.invoice_id=$1 ORDER BY position`, [documentId]);
  expect(rows).toEqual([
    { position: 0, quantity: '2.000000', unit: 'kg', base_unit: 'g', base_quantity: '2000.000000', subtotal: '10.00', line_discount: '0.50',
      allocated_discount: '0.33', discount_eligible: true, tax: '1.00', tax_treatment: 'nonrecoverable', net_cost: '10.17', mapping_id: null },
    { position: 1, quantity: '3.000000', unit: 'pack', base_unit: 'g', base_quantity: '1500.000000', subtotal: '20.00', line_discount: '0.00',
      allocated_discount: '0.67', discount_eligible: true, tax: '2.00', tax_treatment: 'recoverable', net_cost: '19.33', mapping_id: mapping.id },
  ]);
});

it('refuses an approval recorded under another member and a cost that its amounts do not explain', async () => {
  const draft = await purchase('FORGED-1');
  const client = new pg.Client({ connectionString: databaseUrl('T03_TEST_DATABASE_URL', 'profitguard_app') });
  await client.connect();
  const { rows: members } = await fixture.query<{ id: string; own: boolean }>('SELECT id, subject=$2 AS own FROM memberships WHERE tenant_id=$1', [tenant, reviewerSubject]);
  const own = members.find(member => member.own)!.id, other = members.find(member => !member.own)!.id;
  const insert = (approver: string) => client.query(`INSERT INTO invoice_revisions(tenant_id,supplier_id,invoice_id,revision,invoice_date,currency,
    invoice_number,total,header_discount,fees,freight_basis,approved_by,reason)
    SELECT tenant_id,supplier_id,id,1,'2026-11-01','USD','X',1,0,0,'excluded',$1,'x' FROM invoices WHERE supplier_id=$2 RETURNING id`, [approver, draft.supplierId]);
  const line = (revision: string, cost: string) => client.query(`INSERT INTO invoice_lines(tenant_id,supplier_id,revision_id,product_id,net_cost,base_quantity,
    position,quantity,unit,base_unit,subtotal,line_discount,allocated_discount,tax,tax_treatment)
    VALUES($1,$2,$3,$4,$5,1,0,1,'g','g',10,1,2,3,'recoverable')`, [tenant, draft.supplierId, revision, draft.lines[0]!.productId, cost]);
  try {
    await client.query('BEGIN');
    await client.query("SELECT set_config('profitguard.tenant',$1,true), set_config('profitguard.issuer',$2,true), set_config('profitguard.subject',$3,true)",
      [tenant, issuer, reviewerSubject]);
    await client.query('INSERT INTO invoices(tenant_id,supplier_id) VALUES($1,$2)', [tenant, draft.supplierId]);
    await client.query('SAVEPOINT start');
    await expect(insert(other)).rejects.toMatchObject({ code: '42501' });
    await client.query('ROLLBACK TO start');
    const { rows: [revision] } = await insert(own);
    await client.query('SAVEPOINT added');
    await expect(line(revision.id, '10.00')).rejects.toMatchObject({ code: '23514' });
    await client.query('ROLLBACK TO added');
    await line(revision.id, '7.00');
  } finally {
    await client.query('ROLLBACK');
    await client.end();
  }
});

it('lets reviewers set pack sizes that members read and approvals keep', async () => {
  const path = route('/unit-mappings');
  const draft = await purchase('PACK-1');
  const { supplierId } = draft, productId = draft.lines[0]!.productId;
  const body = { supplierId, productId, label: 'Synthetic bag', baseUnitsPerPack: '10000', evidence: 'Stated on the source invoice' };
  status(await request('POST', path, undefined, body), 401);
  status(await request('POST', path, viewer, body), 403);
  status(await request('POST', path, foreignOwner, body), 404);
  status(await request('POST', route('/unit-mappings', foreignTenant), foreignOwner, body), 404);
  status(await request('POST', path, reviewer, { ...body, productId: randomUUID() }), 404);
  for (const bad of [{ baseUnitsPerPack: '0' }, { baseUnitsPerPack: '0.000000' }, { baseUnitsPerPack: '-1' }, { baseUnitsPerPack: 10 },
    { baseUnitsPerPack: 'NaN' }, { baseUnitsPerPack: '1.0000001' }, { label: ' ' }, { evidence: '' }, { approvedBy: randomUUID() }]) {
    status(await request('POST', path, reviewer, { ...body, ...bad }), 422);
  }
  const first = status(await request('POST', path, reviewer, body), 201).json<{ id: string }>();
  expect(first).toEqual({ id: expect.any(String), supplierId, productId, label: 'Synthetic bag', baseUnitsPerPack: '10000', version: 1 });
  const repeat = status(await request('POST', path, reviewer, { ...body, label: ' synthetic  BAG', baseUnitsPerPack: '10000.0' }), 409);
  expect(repeat.json().code).toBe('pack_unchanged');
  const other = status(await request('POST', path, reviewer, { ...body, label: 'Small bag', baseUnitsPerPack: '0.5' }), 201).json();
  expect(other).toMatchObject({ version: 1, baseUnitsPerPack: '0.5' });

  const documentId = await startDraft();
  const pack = { ...draft, lines: [{ ...draft.lines[0]!, unit: 'pack', quantity: '3', mappingId: first.id }] };
  status(await request('PUT', documentPath(documentId) + '/draft', reviewer, { expectedRevision: 1, draft: pack }), 200);
  status(await request('POST', documentPath(documentId) + '/approve', reviewer, { expectedRevision: 2, reason: 'Checked pack' }, randomUUID()), 200);

  const corrected = status(await request('POST', path, reviewer, { ...body, baseUnitsPerPack: '9000' }), 201).json<{ id: string; version: number }>();
  expect(corrected.version).toBe(2);
  const { items } = status(await request('GET', path + '?supplierId=' + supplierId, viewer), 200).json<{ items: { id: string }[] }>();
  expect(items.map(item => item.id).sort()).toEqual([corrected.id, other.id].sort());
  expect(items.find(item => item.id === corrected.id)).toEqual(corrected);
  status(await request('GET', path, foreignOwner), 404);
  expect(status(await request('GET', route('/unit-mappings?supplierId=' + supplierId, foreignTenant), foreignOwner), 200).json())
    .toEqual({ items: [], nextCursor: null });
  const { rows } = await fixture.query(`SELECT l.mapping_id, l.base_quantity::text, m.evidence, m.approved_by = r.approved_by AS own FROM invoice_lines l
    JOIN invoice_revisions r ON r.id=l.revision_id JOIN unit_mappings m ON m.id=l.mapping_id WHERE r.invoice_id=$1`, [documentId]);
  expect(rows).toEqual([{ mapping_id: first.id, base_quantity: '30000.000000', evidence: body.evidence, own: true }]);
  const { rows: events } = await fixture.query("SELECT actor_subject, details FROM audit_events WHERE target_id=$1 AND action='pack_size_approved'", [corrected.id]);
  expect(events).toEqual([{ actor_subject: reviewerSubject, details: { label: body.label, baseUnitsPerPack: '9000', version: 2, evidence: body.evidence } }]);
});

it('gives competing pack size corrections separate versions and takes no direct writes', async () => {
  const draft = await purchase('PACK-RACE');
  const body = { supplierId: draft.supplierId, productId: draft.lines[0]!.productId, label: 'Case', evidence: 'Synthetic source' };
  const saved = await Promise.all(['1', '2', '3', '4'].map(baseUnitsPerPack => request('POST', route('/unit-mappings'), reviewer, { ...body, baseUnitsPerPack })));
  expect(saved.map(response => response.statusCode)).toEqual([201, 201, 201, 201]);
  expect(saved.map(response => response.json<{ version: number }>().version).sort()).toEqual([1, 2, 3, 4]);
  const { items } = status(await request('GET', route('/unit-mappings?supplierId=' + draft.supplierId), reviewer), 200).json();
  expect(items).toHaveLength(1);
  expect(items[0].version).toBe(4);
  const { rows } = await fixture.query(`SELECT has_table_privilege('profitguard_app','unit_mappings','INSERT') AS add,
    has_table_privilege('profitguard_app','unit_mappings','UPDATE') AS edit`);
  expect(rows).toEqual([{ add: false, edit: false }]);
});

const csvHeader = 'invoice_ref,supplier,invoice_number,invoice_date,currency,freight_basis,invoice_discount,fees,total,product,quantity,unit,pack_name,subtotal,line_discount,discount_eligible,tax,tax_treatment';
function upload(auth: string | undefined, csv: string | Buffer, key = randomUUID(), query = '', workspaceId = tenant) {
  return app.inject({ method: 'POST', url: '/api/v1' + route('/documents' + query, workspaceId), payload: csv,
    headers: { 'content-type': 'text/csv; charset=utf-8', 'idempotency-key': key, ...(auth ? { authorization: auth } : {}) } });
}

it('imports a CSV file into drafts that a reviewer can approve', async () => {
  const draft = await purchase('CSV-1');
  status(await request('POST', route('/unit-mappings'), reviewer, { supplierId: draft.supplierId, productId: draft.lines[0]!.productId,
    label: 'Csv bag', baseUnitsPerPack: '500', evidence: 'Synthetic' }), 201);
  const name = ' synthetic  SUPPLIER csv-1', product = 'Synthetic rice CSV-1';
  const csv = [csvHeader,
    `A,${name},CSV-1,2026-11-01,USD,excluded,1.00,0.00,42.00,${product},2,kg,,24.00,1.00,yes,0.00,recoverable`,
    `B,,=1+1,,,,,,,,,,,,,,,`,
    `A,${name},CSV-1,2026-11-01,USD,excluded,1.00,0.00,42.00,${product},3,pack,csv BAG,20.00,0.00,no,0.00,recoverable`].join('\r\n');
  const count = async () => (await fixture.query('SELECT count(*)::int AS n FROM manual_documents WHERE tenant_id=$1', [tenant])).rows[0].n;
  const before = await count();
  status(await upload(undefined, csv), 401);
  status(await upload(viewer, csv), 403);
  status(await upload(foreignOwner, csv), 404);
  expect(status(await upload(foreignOwner, csv, randomUUID(), '', foreignTenant), 422).json().errors).toMatchObject([
    { row: 2, column: 'supplier', code: 'unknown_supplier' }, { row: 2, column: 'product', code: 'unknown_product' }, { row: 4, column: 'product', code: 'unknown_product' }]);
  expect(await count()).toBe(before);
  const key = randomUUID();
  const both = await Promise.all([upload(reviewer, csv, key), upload(reviewer, csv, key)]);
  expect(both.map(response => response.statusCode).sort()).toEqual([200, 201]);
  const result = both[0].json<{ sha256: string; documents: { documentId: string; reference: string; lines: number }[] }>();
  expect(both[1].json()).toEqual(result);
  expect(result.documents).toMatchObject([{ reference: 'A', lines: 2 }, { reference: 'B', lines: 1 }]);
  expect(await count()).toBe(before + 2);
  const [first, second] = result.documents.map(item => documentPath(item.documentId));
  expect(status(await request('GET', first + '/draft', reviewer), 200).json()).toMatchObject({ revision: 1, state: 'needs_review', approvedRevision: null,
    invoiceNumber: 'CSV-1', draft: { supplierId: draft.supplierId, total: '42.00' }, validation: { reason: null } });
  expect(status(await request('GET', second + '/draft', reviewer), 200).json()).toMatchObject({ invoiceNumber: '=1+1', draft: { supplierId: null, total: null },
    validation: { reason: 'incomplete_draft' } });
  status(await request('POST', first + '/approve', reviewer, { expectedRevision: 1, reason: 'Checked import' }, randomUUID()), 200);
  const { rows } = await fixture.query(`SELECT l.base_quantity::text FROM invoice_lines l JOIN invoice_revisions r ON r.id=l.revision_id
    WHERE r.invoice_id=$1 ORDER BY position`, [result.documents[0]!.documentId]);
  expect(rows).toEqual([{ base_quantity: '2000.000000' }, { base_quantity: '1500.000000' }]);
  const { rows: events } = await fixture.query("SELECT details FROM audit_events WHERE target_id=$1 AND action='manual_created'", [result.documents[0]!.documentId]);
  expect(events).toEqual([{ details: { revision: 1, reason: 'CSV import sha256 ' + result.sha256 + ', rows 2 to 4' } }]);

  expect(status(await upload(reviewer, csv), 409).json().code).toBe('duplicate_file');
  expect(await count()).toBe(before + 2);
  status(await upload(reviewer, csv, randomUUID(), '?repeat=true'), 201);
  expect(await count()).toBe(before + 4);
  expect(status(await upload(reviewer, csv.replaceAll('42.00', '43.00'), key), 409).json().code).toBe('idempotency_conflict');
  expect(await count()).toBe(before + 4);
});

it('rejects a bad CSV file as a whole and accepts files only where they belong', async () => {
  const draft = await purchase('CSV-BAD');
  const good = 'A,Synthetic supplier CSV-BAD,X,2026-11-01,USD,excluded,0,0,1,Synthetic rice CSV-BAD,1,kg,,1,0,yes,0,recoverable';
  const bad = status(await upload(reviewer, [csvHeader, good, good.replace(',kg,,', ',pack,No such pack,').replace('A,', 'B,')].join('\n')), 422);
  expect(bad.headers['content-type']).toContain('application/problem+json');
  expect(bad.json()).toMatchObject({ code: 'invalid_csv', retryable: false, errors: [{ row: 3, column: 'pack_name', code: 'unknown_pack' }] });
  expect((await fixture.query('SELECT id FROM manual_drafts WHERE payload->>$1=$2', ['supplierId', draft.supplierId])).rowCount).toBe(0);
  status(await upload(reviewer, csvHeader + '\n' + good, 'not-a-key' as ReturnType<typeof randomUUID>), 422);
  status(await upload(reviewer, Buffer.alloc(2 * 1024 * 1024 + 1, 'a')), 413);
  status(await app.inject({ method: 'POST', url: '/api/v1' + route('/suppliers'), payload: 'a', headers: { authorization: reviewer, 'content-type': 'text/csv' } }), 415);
  const anonymous = status(await upload(undefined, Buffer.alloc(3 * 1024 * 1024, 'a')), 401);
  expect(anonymous.json().code).toBe('session_required');
});

it('imports the largest allowed file within the time limit', async () => {
  await purchase('CSV-MAX');
  const rows = Array.from({ length: 2000 }, (_, i) =>
    `R${i},Synthetic supplier CSV-MAX,M${i},2026-11-01,USD,excluded,0,0,1,Synthetic rice CSV-MAX,1,kg,,1,0,yes,0,recoverable`);
  const started = Date.now();
  const result = status(await upload(reviewer, [csvHeader, ...rows].join('\n')), 201).json<{ documents: unknown[] }>();
  expect(result.documents).toHaveLength(2000);
  expect(Date.now() - started).toBeLessThan(15_000);
}, 30_000);

it('compares approved prices with the last earlier purchase and follows backdated and amended invoices', async () => {
  const base = await purchase('PRICE');
  const { supplierId } = base, line = base.lines[0]!;
  const rice = status(await request('POST', route('/products'), reviewer, { name: 'Price rice', baseUnit: 'kg' }), 201).json<{ id: string }>().id;
  const draftFor = (number: string, date: string, quantity: string, total: string, change: object = {}, lines: object = {}) => ({
    supplierId, invoiceNumber: number, date, currency: 'USD', freightBasis: 'excluded', headerDiscount: '0.00', fees: '0.00', total, ...change,
    lines: [{ ...line, productId: rice, quantity, unit: 'kg', subtotal: total, lineDiscount: '0.00', tax: '0.00', ...lines }] });
  async function save(...values: Parameters<typeof draftFor>) {
    const id = await startDraft();
    status(await request('PUT', documentPath(id) + '/draft', reviewer, { expectedRevision: 1, draft: draftFor(...values) }), 200);
    return id;
  }
  const decide = async (id: string, revision: number, decision = 'approve') =>
    status(await request('POST', documentPath(id) + '/' + decision, reviewer, { expectedRevision: revision, reason: 'Checked' }, randomUUID()), 200);
  async function buy(...values: Parameters<typeof draftFor>) {
    const id = await save(...values);
    await decide(id, 2);
    return id;
  }
  type Item = { invoiceNumber: string; lineId: string };
  const prices = async (query = '') =>
    status(await request('GET', route('/price-observations?productId=' + rice + query), viewer), 200).json<{ items: Item[]; nextCursor: string | null }>();
  const find = async (number: string) => (await prices()).items.find(item => item.invoiceNumber === number);

  // Synthetic cases E01 and E02.
  await buy('P-1', '2026-11-01', '10', '20.00');
  await buy('P-3', '2026-11-03', '30', '72.00');
  await save('P-DRAFT', '2026-11-02', '10', '1.00');
  const first = await prices();
  expect(first.items).toMatchObject([
    { invoiceNumber: 'P-3', unitCost: '2.400000', netCost: '72.00', baseQuantity: '30', currency: 'USD', baseUnit: 'kg', reason: null, supplier: { id: supplierId },
      comparison: { baseline: { invoiceNumber: 'P-1', unitCost: '2.000000', revision: 2 }, changePct: '20.00', estimatedImpact: '12.00', increaseAlert: true } },
    { invoiceNumber: 'P-1', unitCost: '2.000000', reason: 'missing_baseline', comparison: null }]);
  expect((await prices('&from=2026-11-02')).items).toEqual([first.items[0]]);
  expect((await prices('&to=2026-11-02')).items).toEqual([first.items[1]]);
  expect((await prices('&currency=LKR')).items).toEqual([]);
  expect((await prices('&supplierId=' + randomUUID())).items).toEqual([]);

  // A backdated approval takes over as the baseline. Its amendment counts only once approved.
  const backdated = await buy('P-2', '2026-11-02', '10', '30.00');
  expect(await find('P-3')).toMatchObject({ comparison: { baseline: { invoiceNumber: 'P-2' }, changePct: '-20.00', estimatedImpact: '-18.00', increaseAlert: false } });
  expect(await find('P-2')).toMatchObject({ comparison: { baseline: { invoiceNumber: 'P-1' }, changePct: '50.00' } });
  async function amend(revision: number) {
    status(await request('POST', route('/invoices/' + backdated + '/amend'), reviewer, { expectedApprovedRevision: 2, reason: 'Correct' }, randomUUID()), 200);
    status(await request('PUT', documentPath(backdated) + '/draft', reviewer,
      { expectedRevision: revision, draft: draftFor('P-2', '2026-11-02', '10', '24.00') }), 200);
    expect(await find('P-3')).toMatchObject({ comparison: { changePct: '-20.00' } });
  }
  await amend(3);
  await decide(backdated, 4, 'reject');
  expect(await find('P-3')).toMatchObject({ comparison: { changePct: '-20.00' } });
  await amend(5);
  await decide(backdated, 6);
  expect(await find('P-3')).toMatchObject({ comparison: { changePct: '0.00', estimatedImpact: '0.00', increaseAlert: false } });
  expect((await prices()).items).toHaveLength(3);

  // Dates, currencies and tax treatments never mix. The latest approval of a date is the next baseline.
  // Line IDs are random, so several same-day invoices show that approval order decides.
  for (const number of ['P-3C', 'P-3D', 'P-3E', 'P-3F', 'P-3B']) await buy(number, '2026-11-03', '10', '25.00');
  expect(await find('P-3B')).toMatchObject({ comparison: { baseline: { invoiceNumber: 'P-2' } } });
  await buy('P-LKR', '2026-11-04', '10', '9000.00', { currency: 'LKR' });
  await buy('P-TAX', '2026-11-05', '10', '50.00', {}, { taxTreatment: 'nonrecoverable' });
  await buy('P-FREE', '2026-11-06', '10', '0.00');
  await buy('P-7', '2026-11-07', '10', '10.00');
  for (const number of ['P-LKR', 'P-TAX']) expect(await find(number)).toMatchObject({ reason: 'missing_baseline', comparison: null });
  expect(await find('P-FREE')).toMatchObject({ comparison: { baseline: { invoiceNumber: 'P-3B' }, changePct: '-100.00' } });
  expect(await find('P-7')).toMatchObject({ reason: 'zero_baseline', comparison: null });

  const path = '/price-observations';
  status(await request('GET', route(path)), 401);
  status(await request('GET', route(path), foreignOwner), 404);
  const foreign = status(await request('GET', route(path + '?productId=' + rice, foreignTenant), foreignOwner), 200);
  expect(foreign.json()).toEqual({ items: [], nextCursor: null });
  status(await request('GET', route(path + '?after=' + first.items[0]!.lineId, foreignTenant), foreignOwner), 422);
  for (const query of ['after=' + randomUUID(), 'from=2026-13-01', 'currency=EUR', 'tenantId=' + foreignTenant]) {
    status(await request('GET', route(path + '?' + query), viewer), 422);
  }

  // Pages keep their order, repeat nothing and compare across the page boundary.
  const many = await startDraft();
  const wide = draftFor('P-WIDE', '2026-10-01', '1', '100.00');
  status(await request('PUT', documentPath(many) + '/draft', reviewer, { expectedRevision: 1,
    draft: { ...wide, lines: Array.from({ length: 100 }, () => ({ ...wide.lines[0], subtotal: '1.00' })) } }), 200);
  await decide(many, 2);
  const page = await prices();
  expect(page.items).toHaveLength(100);
  expect(page.nextCursor).toBe(page.items[99]!.lineId);
  const rest = await prices('&after=' + page.nextCursor);
  expect(rest.nextCursor).toBeNull();
  expect(new Set([...page.items, ...rest.items].map(item => item.lineId)).size).toBe(112);
  expect(await find('P-1')).toMatchObject({ comparison: { baseline: { invoiceNumber: 'P-WIDE', unitCost: '1.000000' }, changePct: '100.00' } });
}, 30_000);

it('blocks a possible duplicate until a reviewer marks that exact pair as different', async () => {
  const draft = await purchase('00Dup-é');
  type Stored = { revision: number; state: string; duplicates: { documentId: string; revision: number; distinctReason: string | null }[] };
  const read = async (id: string) => status(await request('GET', documentPath(id) + '/draft', reviewer), 200).json<Stored>();
  const put = async (id: string, revision: number, change: object = {}) =>
    status(await request('PUT', documentPath(id) + '/draft', reviewer, { expectedRevision: revision, draft: { ...draft, ...change } }), 200).json<Stored>();
  async function save(change: object = {}) {
    const id = await startDraft();
    await put(id, 1, change);
    return id;
  }
  const approve = (id: string, revision = 2) =>
    request('POST', documentPath(id) + '/approve', reviewer, { expectedRevision: revision, reason: 'Checked' }, randomUUID());
  const distinct = (id: string, revision: number, duplicateId: string, duplicateRevision: number, auth = reviewer, key = randomUUID(), reason = 'Second delivery') =>
    request('POST', documentPath(id) + '/distinct', auth, { expectedRevision: revision, duplicateId, duplicateRevision, reason }, key);
  const amend = async (id: string, approved: number) =>
    status(await request('POST', route('/invoices/' + id + '/amend'), reviewer, { expectedApprovedRevision: approved, reason: 'Correct' }, randomUUID()), 200);

  // A draft or a rejected draft is not a duplicate of anything, and nothing else may match loosely.
  const rejected = await save();
  status(await request('POST', documentPath(rejected) + '/reject', reviewer, { expectedRevision: 2, reason: 'Wrong' }, randomUUID()), 200);
  const first = await save(), other = await save({ invoiceNumber: '00DUP-E\u0301', total: '24' });
  expect((await read(other)).duplicates).toEqual([]);
  status(await approve(first), 200);
  for (const change of [{ invoiceNumber: '0Dup-é' }, { invoiceNumber: '00Dupé' }, { currency: 'LKR' }, { total: '24.01' }]) {
    expect((await put(await startDraft(), 1, change)).duplicates).toEqual([]);
  }
  expect((await read(other)).duplicates).toEqual([{ documentId: first, revision: 2, invoiceNumber: '00Dup-é', date: '2026-11-01',
    currency: 'USD', total: '24.00', lines: 1, distinctReason: null }]);
  expect(status(await approve(other), 409).json()).toMatchObject({ code: 'duplicate_invoice' });
  expect(await read(other)).toMatchObject({ revision: 2, state: 'needs_review' });

  // Only a reviewer of the workspace decides, and only about the pair they saw.
  status(await distinct(other, 2, first, 2, ''), 401);
  status(await distinct(other, 2, first, 2, viewer), 403);
  status(await distinct(other, 2, first, 2, foreignOwner), 404);
  status(await distinct(other, 1, first, 2), 409);
  status(await distinct(other, 2, first, 1), 409);
  status(await distinct(other, 2, rejected, 2), 409);
  status(await distinct(other, 2, first, 2, reviewer, randomUUID(), ' '), 422);
  const key = randomUUID();
  const both = await Promise.all([distinct(other, 2, first, 2, reviewer, key), distinct(other, 2, first, 2, reviewer, key)]);
  for (const response of both) {
    expect(status(response, 200).json()).toMatchObject({ state: 'needs_review', duplicates: [{ documentId: first, distinctReason: 'Second delivery' }] });
  }
  status(await distinct(other, 2, first, 2, reviewer, key, 'Another reason'), 409);
  status(await distinct(other, 2, first, 2, reviewer, randomUUID(), 'A late repeat'), 200);
  const { rows } = await fixture.query('SELECT revision, other_id, other_revision, rule_version, reason FROM duplicate_decisions WHERE document_id=$1', [other]);
  expect(rows).toEqual([{ revision: 2, other_id: first, other_revision: 2, rule_version: 1, reason: 'Second delivery' }]);
  expect((await fixture.query("SELECT details FROM audit_events WHERE target_id=$1 AND action='manual_marked_distinct'", [other])).rows)
    .toEqual([{ details: { revision: 2, reason: 'Second delivery' } }]);

  // A new draft revision is a new question.
  await put(other, 2, { date: '2026-11-02' });
  expect((await read(other)).duplicates).toMatchObject([{ distinctReason: null }]);
  status(await approve(other, 3), 409);
  status(await distinct(other, 3, first, 2), 200);
  expect(status(await approve(other, 3), 200).json()).toMatchObject({ state: 'approved', duplicates: [] });

  // A third copy needs a decision about each invoice in effect.
  const third = await save();
  expect((await read(third)).duplicates.map(duplicate => [duplicate.documentId, duplicate.revision])).toEqual([[first, 2], [other, 3]]);
  status(await distinct(third, 2, first, 2), 200);
  status(await approve(third), 409);
  status(await distinct(third, 2, other, 3), 200);

  // A changed approval is also a new question. Once its total differs, it no longer matches.
  await amend(first, 2);
  expect((await read(first)).duplicates).toMatchObject([{ documentId: other }]);
  const line = { ...draft.lines[0]!, subtotal: '25.00' };
  await put(first, 3, { total: '25.00', lines: [line] });
  status(await approve(first, 4), 200);
  expect((await read(third)).duplicates.map(duplicate => duplicate.documentId)).toEqual([other]);
  await amend(other, 3);
  await put(other, 4, { date: '2026-11-03' });
  status(await distinct(third, 2, first, 4), 409);
  // The first invoice freed the plain key, and the other is still protected.
  status(await approve(other, 5), 200);
  expect((await read(third)).duplicates).toMatchObject([{ documentId: other, revision: 5, distinctReason: null }]);
  status(await approve(third), 409);
  status(await distinct(third, 2, other, 5), 200);
  status(await approve(third), 200);
}, 30_000);

it('lets one of two identical drafts through when both are approved at once', async () => {
  const draft = await purchase('DUP-RACE');
  const ids = await Promise.all([startDraft(), startDraft()]);
  for (const id of ids) status(await request('PUT', documentPath(id) + '/draft', reviewer, { expectedRevision: 1, draft }), 200);
  const results = await Promise.all(ids.map(id =>
    request('POST', documentPath(id) + '/approve', reviewer, { expectedRevision: 2, reason: 'Checked' }, randomUUID())));
  expect(results.map(result => result.statusCode).sort()).toEqual([200, 409]);
});

it('keeps duplicate decisions permanent, personal and inside their workspace', async () => {
  const draft = await purchase('DUP-FORGED');
  const ids = [await startDraft(), await startDraft()];
  for (const id of ids) status(await request('PUT', documentPath(id) + '/draft', reviewer, { expectedRevision: 1, draft }), 200);
  status(await request('POST', documentPath(ids[0]!) + '/approve', reviewer, { expectedRevision: 2, reason: 'Checked' }, randomUUID()), 200);
  const { rows: members } = await fixture.query<{ id: string; own: boolean }>('SELECT id, subject=$2 AS own FROM memberships WHERE tenant_id=$1', [tenant, reviewerSubject]);
  const client = new pg.Client({ connectionString: databaseUrl('T03_TEST_DATABASE_URL', 'profitguard_app') });
  await client.connect();
  const insert = (decider: string) => client.query(`INSERT INTO duplicate_decisions(tenant_id,document_id,revision,other_id,other_revision,rule_version,reason,decided_by)
    VALUES($1,$2,2,$3,2,1,'x',$4)`, [tenant, ids[1], ids[0], decider]);
  try {
    await client.query('BEGIN');
    expect((await client.query('SELECT reason FROM duplicate_decisions')).rowCount).toBe(0);
    await client.query("SELECT set_config('profitguard.tenant',$1,true), set_config('profitguard.issuer',$2,true), set_config('profitguard.subject',$3,true)",
      [tenant, issuer, reviewerSubject]);
    await client.query('SAVEPOINT start');
    await expect(insert(members.find(member => !member.own)!.id)).rejects.toMatchObject({ code: '42501' });
    await client.query('ROLLBACK TO start');
    await insert(members.find(member => member.own)!.id);
    for (const change of ["UPDATE duplicate_decisions SET reason='y'", 'DELETE FROM duplicate_decisions']) {
      await client.query('SAVEPOINT kept');
      await expect(client.query(change)).rejects.toMatchObject({ code: '42501' });
      await client.query('ROLLBACK TO kept');
    }
  } finally {
    await client.query('ROLLBACK');
    await client.end();
  }
});

it('raises price alerts at exactly 5% and keeps a decision only while both prices stand', async () => {
  const base = await purchase('ALERT');
  const { supplierId } = base, line = base.lines[0]!;
  const draftFor = (number: string, date: string, total: string) => ({ ...base, invoiceNumber: number, date, total, headerDiscount: '0.00',
    lines: [{ ...line, quantity: '10', subtotal: total, lineDiscount: '0.00', tax: '0.00' }] });
  async function buy(number: string, date: string, total: string) {
    const id = await startDraft();
    status(await request('PUT', documentPath(id) + '/draft', reviewer, { expectedRevision: 1, draft: draftFor(number, date, total) }), 200);
    status(await request('POST', documentPath(id) + '/approve', reviewer, { expectedRevision: 2, reason: 'Checked' }, randomUUID()), 200);
    return id;
  }
  type Item = { lineId: string; invoiceNumber: string; status: string; version: number; decision: { reason: string } | null;
    comparison: { baseline: { lineId: string; invoiceNumber: string } } };
  const list = async (query = '', auth = viewer) =>
    status(await request('GET', route('/alerts?supplierId=' + supplierId + query), auth), 200).json<{ items: Item[]; nextCursor: string | null }>();
  const numbers = async (query = '') => (await list(query)).items.map(item => item.invoiceNumber);
  const decide = (item: Item, change: object = {}, auth = reviewer) => request('PATCH', route('/alerts/' + item.lineId), auth,
    { baselineLineId: item.comparison.baseline.lineId, expectedVersion: item.version, status: 'acknowledged', reason: 'Supplier raised it', ...change });

  await buy('A-1', '2026-11-01', '100.00');
  const second = await buy('A-2', '2026-11-02', '105.00');
  await buy('A-3', '2026-11-03', '110.24');
  await buy('A-4', '2026-11-04', '120.00');
  await buy('A-5', '2026-11-05', '90.00');
  expect(await numbers()).toEqual(['A-4', 'A-2']);
  const [fourth, two] = (await list()).items as [Item, Item];
  expect(two).toMatchObject({ type: 'price_increase', status: 'open', version: 0, decision: null, unitCost: '0.010500',
    comparison: { baseline: { invoiceNumber: 'A-1' }, changePct: '5.00', estimatedImpact: '5.00', increaseAlert: true } });
  // Every price the domain marks as an increase is an alert, and nothing else is.
  const prices = status(await request('GET', route('/price-observations?supplierId=' + supplierId), viewer), 200)
    .json<{ items: { invoiceNumber: string; comparison: { increaseAlert: boolean } | null }[] }>();
  expect(prices.items.filter(item => item.comparison?.increaseAlert).map(item => item.invoiceNumber)).toEqual(await numbers());
  expect(await numbers('&from=2026-11-03&type=price_increase')).toEqual(['A-4']);

  status(await decide(two, {}, ''), 401);
  status(await decide(two, {}, viewer), 403);
  status(await decide(two, {}, foreignOwner), 404);
  for (const change of [{ status: 'open' }, { reason: ' ' }, { extra: 1 }]) status(await decide(two, change), 422);
  status(await decide(two, { expectedVersion: 1 }), 409);
  expect(status(await decide(two, { baselineLineId: fourth.lineId }), 409).json()).toMatchObject({ code: 'alert_changed' });
  status(await request('PATCH', route('/alerts/' + randomUUID()), reviewer, { baselineLineId: two.lineId, expectedVersion: 0, status: 'dismissed', reason: 'x' }), 404);
  status(await request('GET', route('/alerts')), 401);
  status(await request('GET', route('/alerts'), foreignOwner), 404);
  for (const query of ['status=closed', 'type=fraud', 'after=' + randomUUID()]) status(await request('GET', route('/alerts?' + query), viewer), 422);

  const both = await Promise.all([decide(two), decide(two, { status: 'dismissed' })]);
  expect(both.map(response => response.statusCode).sort()).toEqual([200, 409]);
  expect(both.find(response => response.statusCode === 200)!.json()).toMatchObject({ version: 1, decision: { reason: 'Supplier raised it' } });
  status(await decide(two, { expectedVersion: 1, status: 'dismissed', reason: 'One-off' }), 200);
  expect(await numbers('&status=open')).toEqual(['A-4']);
  expect(await numbers('&status=acknowledged')).toEqual([]);
  expect((await list('&status=dismissed')).items).toMatchObject([{ invoiceNumber: 'A-2', version: 2, decision: { reason: 'One-off' } }]);
  expect(await numbers()).toEqual(['A-4', 'A-2']);
  const { rows } = await fixture.query("SELECT details->>'reason' AS reason FROM audit_events WHERE target_id=$1 AND action IN ('alert_acknowledged','alert_dismissed') ORDER BY created_at", [two.lineId]);
  expect(rows).toEqual([{ reason: 'Supplier raised it' }, { reason: 'One-off' }]);

  // A decision about another earlier price says nothing about the new one.
  status(await decide(fourth, { status: 'dismissed' }), 200);
  expect(await numbers('&status=open')).toEqual([]);
  await buy('A-3B', '2026-11-03', '108.00');
  expect((await list('&status=open')).items).toMatchObject([{ invoiceNumber: 'A-4', version: 0, comparison: { baseline: { invoiceNumber: 'A-3B' } } }]);
  expect(status(await decide(fourth), 409).json()).toMatchObject({ code: 'alert_changed' });

  // Amending the purchase opens its alert again. Amending the earlier price away removes it.
  const amend = async (id: string, approved: number, date: string, total: string) => {
    status(await request('POST', route('/invoices/' + id + '/amend'), reviewer, { expectedApprovedRevision: approved, reason: 'Correct' }, randomUUID()), 200);
    status(await request('PUT', documentPath(id) + '/draft', reviewer, { expectedRevision: approved + 1, draft: draftFor('A-2', date, total) }), 200);
    status(await request('POST', documentPath(id) + '/approve', reviewer, { expectedRevision: approved + 2, reason: 'Checked' }, randomUUID()), 200);
  };
  await amend(second, 2, '2026-11-02', '106.00');
  expect((await list('&status=open')).items).toMatchObject([{ invoiceNumber: 'A-4' }, { invoiceNumber: 'A-2', version: 0, decision: null }]);
  status(await decide(two, { expectedVersion: 2 }), 409);
  await amend(second, 4, '2026-11-02', '101.00');
  expect((await numbers()).sort()).toEqual(['A-3', 'A-3B', 'A-4']);
}, 30_000);

it('lets the application record alert decisions only through the audited check', async () => {
  const client = new pg.Client({ connectionString: databaseUrl('T03_TEST_DATABASE_URL', 'profitguard_app') });
  await client.connect();
  try {
    await client.query('BEGIN');
    expect((await client.query('SELECT reason FROM alert_decisions')).rowCount).toBe(0);
    await client.query("SELECT set_config('profitguard.tenant',$1,true), set_config('profitguard.issuer',$2,true), set_config('profitguard.subject',$3,true)",
      [tenant, issuer, reviewerSubject]);
    expect((await client.query('SELECT reason FROM alert_decisions')).rowCount).toBe(3);
    for (const change of ['INSERT INTO alert_decisions SELECT * FROM alert_decisions', "UPDATE alert_decisions SET reason='y'", 'DELETE FROM alert_decisions']) {
      await client.query('SAVEPOINT kept');
      await expect(client.query(change)).rejects.toMatchObject({ code: '42501' });
      await client.query('ROLLBACK TO kept');
    }
    await client.query("SELECT set_config('profitguard.subject',$1,true)", [randomUUID()]);
    expect((await client.query("SELECT guard.decide_alert(gen_random_uuid(),gen_random_uuid(),1,0,'dismissed','x') AS outcome")).rows).toEqual([{ outcome: 403 }]);
  } finally {
    await client.query('ROLLBACK');
    await client.end();
  }
});

it('summarises approved invoices by currency for every member and shows drafts to reviewers only', async () => {
  const auth = await bearer('dashboard-owner@example.test');
  const space = await workspace(auth, 'Dashboard workspace');
  const read = async (query = '') => status(await request('GET', route('/dashboard' + query, space), auth), 200).json();
  expect(await read()).toEqual({ asOf: expect.any(String), spend: [], pendingReview: 0, openAlerts: { count: 0, more: false }, recent: [] });

  const base = await purchase('DASH', auth, space), other = await purchase('DASH-2', auth, space);
  const at = (id: string, action = '') => route('/documents/' + id + action, space);
  async function save(number: string, date: string, total: string, change: object = {}) {
    const id = status(await request('POST', route('/documents', space), auth, { mode: 'manual' }, randomUUID()), 201).json<{ documentId: string }>().documentId;
    await put(id, 1, number, date, total, change);
    return id;
  }
  const put = async (id: string, revision: number, number: string, date: string, total: string, change: object = {}) => {
    const draft = { ...base, invoiceNumber: number, date, total, headerDiscount: '0.00', ...change };
    const lines = draft.lines.map(line => ({ ...line, quantity: '1', subtotal: total, lineDiscount: '0.00', tax: '0.00' }));
    status(await request('PUT', at(id, '/draft'), auth, { expectedRevision: revision, draft: { ...draft, lines } }), 200);
  };
  const decide = async (id: string, revision: number, action = 'approve') =>
    status(await request('POST', at(id, '/' + action), auth, { expectedRevision: revision, reason: 'Checked' }, randomUUID()), 200);
  async function buy(...values: Parameters<typeof save>) {
    const id = await save(...values);
    await decide(id, 2);
    return id;
  }
  const first = await buy('D-1', '2026-11-01', '100.10');
  await buy('D-2', '2026-11-02', '200.20');
  await buy('D-3', '2026-11-03', '3000.00', { currency: 'LKR' });
  await buy('D-4', '2026-11-04', '5.05', { supplierId: other.supplierId, lines: other.lines });
  await save('D-DRAFT', '2026-11-05', '999.00');
  await decide(await save('D-NO', '2026-11-05', '888.00'), 2, 'reject');

  const all = await read();
  expect(all).toMatchObject({ pendingReview: 1, openAlerts: { count: 1, more: false },
    spend: [{ currency: 'LKR', invoices: 1, total: '3000.00' }, { currency: 'USD', invoices: 3, total: '305.35' }] });
  expect(all.recent.map((item: { invoiceNumber: string }) => item.invoiceNumber)).toEqual(['D-4', 'D-3', 'D-2', 'D-1']);
  expect(all.recent[3]).toEqual({ invoiceId: first, revision: 2, invoiceNumber: 'D-1', date: '2026-11-01', supplier: 'Synthetic supplier DASH',
    currency: 'USD', total: '100.10', approvedAt: expect.any(String) });
  expect(await read('?supplierId=' + other.supplierId)).toMatchObject({ spend: [{ currency: 'USD', invoices: 1, total: '5.05' }], pendingReview: 1, openAlerts: { count: 0 } });
  expect(await read('?from=2026-11-02&to=2026-11-02')).toMatchObject({ spend: [{ currency: 'USD', invoices: 1, total: '200.20' }], openAlerts: { count: 1 } });

  // An open amendment changes nothing. Once approved, its date and total replace the earlier ones.
  status(await request('POST', route('/invoices/' + first + '/amend', space), auth, { expectedApprovedRevision: 2, reason: 'Correct' }, randomUUID()), 200);
  await put(first, 3, 'D-1', '2026-10-01', '150.00');
  expect(await read()).toMatchObject({ spend: all.spend, pendingReview: 2 });
  await decide(first, 4);
  expect((await read()).spend).toEqual([all.spend[0], { currency: 'USD', invoices: 3, total: '355.25' }]);
  expect((await read('?from=2026-11-01&to=2026-11-01')).spend).toEqual([]);
  expect((await read()).recent[0]).toMatchObject({ invoiceNumber: 'D-1', revision: 4 });

  expect(status(await request('GET', route('/dashboard'), reviewer), 200).json().pendingReview).toBeGreaterThan(0);
  const seen = status(await request('GET', route('/dashboard'), viewer), 200).json();
  expect(seen.pendingReview).toBeNull();
  expect(seen.recent).toHaveLength(10);
  expect(seen.spend.length).toBeGreaterThan(0);
  status(await request('GET', route('/dashboard', space)), 401);
  status(await request('GET', route('/dashboard', space), viewer), 404);
  for (const query of ['from=2026-02-30', 'currency=USD', 'tenantId=' + tenant]) status(await request('GET', route('/dashboard?' + query), viewer), 422);
}, 30_000);

it('replaces the price marker with every change the price pages read, and only then', async () => {
  const marker = async (workspaceId = tenant) =>
    (await fixture.query<{ token: string }>('SELECT token FROM price_versions WHERE tenant_id = $1', [workspaceId])).rows[0]?.token;
  const changes = async (expected: boolean, work: () => Promise<unknown>) => {
    const before = await marker();
    await work();
    expect(before).toBeTruthy();
    expect(await marker() !== before).toBe(expected);
  };
  let base!: Awaited<ReturnType<typeof purchase>>;
  await changes(true, async () => { base = await purchase('MARK'); });
  const line = base.lines[0]!;
  const draft = (number: string, date: string, total: string) => ({ ...base, invoiceNumber: number, date, headerDiscount: '0.00', total,
    lines: [{ ...line, quantity: '10', subtotal: total, lineDiscount: '0.00', tax: '0.00' }] });
  const save = async (number: string, date: string, total: string) => {
    const id = await startDraft();
    status(await request('PUT', documentPath(id) + '/draft', reviewer, { expectedRevision: 1, draft: draft(number, date, total) }), 200);
    return id;
  };
  const approve = async (id: string) =>
    status(await request('POST', documentPath(id) + '/approve', reviewer, { expectedRevision: 2, reason: 'Checked' }, randomUUID()), 200);
  const alerts = async () => status(await request('GET', route('/alerts?supplierId=' + base.supplierId), viewer), 200)
    .json<{ items: { lineId: string; status: string; version: number; comparison: { baseline: { lineId: string } } }[] }>().items;

  // Reading the pages and saving a draft leave the marker alone, so repeated reads can reuse the computed page.
  const first = await save('MARK-1', '2026-11-01', '100.00');
  await changes(false, async () => {
    for (const path of ['/price-observations', '/alerts', '/dashboard']) status(await request('GET', route(path), viewer), 200);
  });
  await changes(true, () => approve(first));
  const second = await save('MARK-2', '2026-11-02', '110.00');
  await changes(true, () => approve(second));
  const [rise] = await alerts();
  expect(rise).toMatchObject({ status: 'open', version: 0 });
  expect(await alerts()).toEqual([rise]);
  // A decision changes the marker, so the next read shows it at once instead of the page computed before it.
  await changes(true, async () => status(await request('PATCH', route('/alerts/' + rise!.lineId), reviewer,
    { baselineLineId: rise!.comparison.baseline.lineId, expectedVersion: 0, status: 'acknowledged', reason: 'Agreed' }), 200));
  expect(await alerts()).toMatchObject([{ lineId: rise!.lineId, status: 'acknowledged', version: 1 }]);

  // A new workspace has no marker until its first catalog entry; its pages are computed every time until then.
  const fresh = await workspace(foreignOwner, 'Marker workspace');
  expect(await marker(fresh)).toBeUndefined();
  status(await request('GET', route('/price-observations', fresh), foreignOwner), 200);
  status(await request('POST', route('/suppliers', fresh), foreignOwner, { name: 'First supplier' }), 201);
  expect(await marker(fresh)).toBeTruthy();

  // Only the database triggers write the marker.
  const client = new pg.Client({ connectionString: databaseUrl('T03_TEST_DATABASE_URL', 'profitguard_app') });
  await client.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT set_config('profitguard.tenant',$1,true), set_config('profitguard.issuer',$2,true), set_config('profitguard.subject',$3,true)",
      [tenant, issuer, reviewerSubject]);
    expect((await client.query('SELECT token FROM price_versions')).rows).toEqual([{ token: await marker() }]);
    for (const change of ['UPDATE price_versions SET token = gen_random_uuid()', 'DELETE FROM price_versions',
      'INSERT INTO price_versions VALUES (gen_random_uuid(), gen_random_uuid())']) {
      await client.query('SAVEPOINT kept');
      await expect(client.query(change)).rejects.toMatchObject({ code: '42501' });
      await client.query('ROLLBACK TO kept');
    }
  } finally {
    await client.query('ROLLBACK');
    await client.end();
  }
}, 30_000);
