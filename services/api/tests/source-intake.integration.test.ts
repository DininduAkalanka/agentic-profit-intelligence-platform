import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SignJWT } from 'jose';
import pg from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { LocalSourceStore, type SourceStore } from '../src/sources/store.js';
import { jpeg, pdf, png } from '../../../tests/fixtures/source-files.js';

const issuer = 'https://source-intake.example.test';
const audience = 'authenticated';
const keys = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const jwks = { keys: [{ ...keys.publicKey.export({ format: 'jwk' }), kid: 'source-intake', alg: 'ES256' }] };

function databaseUrl(variable: string, role: string) {
  const url = new URL(process.env[variable] ?? '');
  if (url.hostname !== '127.0.0.1' || url.username !== role || url.pathname !== '/profitguard') throw new Error('Disposable harness required');
  return url.href;
}

const fixture = new pg.Pool({ connectionString: databaseUrl('T03_FIXTURE_OWNER_URL', 'profitguard_owner') });
const settings = { databaseUrl: databaseUrl('T03_TEST_DATABASE_URL', 'profitguard_app'), issuer, audience, poolSize: 4, jwks };
let root: string;
let app: Awaited<ReturnType<typeof createApp>>;
let owner: string, reviewer: string, viewer: string, foreignOwner: string, tenant: string;
// A test can make the next write fail, or run a step right after the file is stored.
const hooks: { failPut?: boolean; afterPut?: () => Promise<void>; puts: number } = { puts: 0 };

class ObservedStore implements SourceStore {
  constructor(private readonly inner: SourceStore) {}
  async put(tenantId: string, key: string, bytes: Uint8Array) {
    hooks.puts += 1;
    if (hooks.failPut) throw new Error('synthetic storage outage');
    await this.inner.put(tenantId, key, bytes);
    await hooks.afterPut?.();
  }
  read(tenantId: string, key: string) { return this.inner.read(tenantId, key); }
  remove(tenantId: string, key: string) { return this.inner.remove(tenantId, key); }
}

async function bearer(email: string) {
  return 'Bearer ' + await new SignJWT({ email, email_verified: true })
    .setSubject(randomUUID()).setIssuer(issuer).setAudience(audience).setExpirationTime('10m')
    .setProtectedHeader({ alg: 'ES256', kid: 'source-intake' }).sign(keys.privateKey);
}

function json(method: 'GET' | 'POST', path: string, auth: string, body?: object) {
  return app.inject({ method, url: '/api/v1' + path, headers: { authorization: auth }, ...(body ? { payload: body } : {}) });
}

function upload(bytes: Buffer, type: string, auth?: string, key: string | null = randomUUID(), target = app, path = '/documents') {
  return target.inject({ method: 'POST', url: '/api/v1/tenants/' + tenant + path, payload: bytes,
    headers: { 'content-type': type, ...(auth ? { authorization: auth } : {}), ...(key ? { 'idempotency-key': key } : {}) } });
}

async function stored() {
  const files = await readdir(join(root, 'objects', tenant)).catch(() => [] as string[]);
  const staging = await readdir(join(root, 'staging')).catch(() => [] as string[]);
  const { rows } = await fixture.query(`SELECT (SELECT count(*)::int FROM source_files WHERE tenant_id=$1) AS sources,
    (SELECT count(*)::int FROM jobs WHERE tenant_id=$1) AS jobs, (SELECT count(*)::int FROM manual_documents WHERE tenant_id=$1) AS documents`, [tenant]);
  return { files: files.length, staging: staging.length, ...rows[0] as { sources: number; jobs: number; documents: number } };
}

beforeAll(async () => {
  const marker = process.env.T03_TEST_RUN_ID;
  const { rows } = await fixture.query("SELECT shobj_description(oid,'pg_database') AS marker FROM pg_database WHERE datname=current_database()");
  if (!marker?.startsWith('profitguard-test-') || rows[0]?.marker !== marker) throw new Error('Fresh harness database required');
  root = await mkdtemp(join(tmpdir(), 'profitguard-sources-'));
  app = await createApp(settings, new ObservedStore(new LocalSourceStore(root)));
  await app.init();
  owner = await bearer('source-owner@example.test');
  reviewer = await bearer('source-reviewer@example.test');
  viewer = await bearer('source-viewer@example.test');
  foreignOwner = await bearer('source-foreign@example.test');
  tenant = (await json('POST', '/tenants', owner, { name: 'Source intake workspace', timezone: 'Asia/Colombo', currency: 'USD' })).json<{ id: string }>().id;
  await json('POST', '/tenants', foreignOwner, { name: 'Foreign source workspace', timezone: 'Asia/Colombo', currency: 'USD' });
  for (const [auth, email, role] of [[reviewer, 'source-reviewer@example.test', 'reviewer'], [viewer, 'source-viewer@example.test', 'viewer']] as const) {
    const { token } = (await json('POST', '/tenants/' + tenant + '/invitations', owner, { email, role })).json<{ token: string }>();
    expect((await json('POST', '/invitations/accept', auth, { token })).statusCode).toBe(200);
  }
});

afterAll(async () => {
  await app?.close();
  await fixture.end();
  if (root) await rm(root, { recursive: true, force: true });
});

// JOB-01 (docs/10): the same upload repeated with one key makes one document, one file and one job.
it('keeps a checked file privately and records one document, file and job for a replayed upload', async () => {
  expect((await upload(pdf(), 'application/pdf')).statusCode).toBe(401);
  expect((await upload(pdf(), 'application/pdf', viewer)).statusCode).toBe(403);
  expect((await upload(pdf(), 'application/pdf', foreignOwner)).statusCode).toBe(404);
  expect(await stored()).toEqual({ files: 0, staging: 0, sources: 0, jobs: 0, documents: 0 });
  // A caller who may not upload is refused before anything is written.
  expect(hooks.puts).toBe(0);

  const bytes = png(1200, 1600);
  const key = randomUUID();
  const responses = await Promise.all([upload(bytes, 'image/png', reviewer, key), upload(bytes, 'image/png', reviewer, key)]);
  expect(responses.map(response => response.statusCode)).toEqual([202, 202]);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const receipt = responses[0]!.json<{ documentId: string; source: { jobId: string } }>();
  expect(receipt).toEqual({ documentId: expect.any(String), revision: 1, state: 'needs_review', source: {
    mediaType: 'image/png', bytes: bytes.length, sha256, scan: 'pending', jobId: expect.any(String), job: 'awaiting_scan', jobError: null, expired: false } });
  expect(responses[1]!.json()).toEqual(receipt);
  expect(await stored()).toEqual({ files: 1, staging: 0, sources: 1, jobs: 1, documents: 1 });

  const { rows: [file] } = await fixture.query('SELECT storage_key, uploaded_by FROM source_files WHERE tenant_id=$1 AND document_id=$2', [tenant, receipt.documentId]);
  expect(await readFile(join(root, 'objects', tenant, file.storage_key))).toEqual(bytes);
  const { rows: [job] } = await fixture.query('SELECT id, kind, state FROM jobs WHERE tenant_id=$1 AND document_id=$2', [tenant, receipt.documentId]);
  expect(job).toEqual({ id: receipt.source.jobId, kind: 'extract', state: 'awaiting_scan' });
  const { rows: events } = await fixture.query("SELECT details FROM audit_events WHERE tenant_id=$1 AND target_id=$2 AND action='manual_uploaded'", [tenant, receipt.documentId]);
  expect(events).toEqual([{ details: { revision: 1, reason: `Uploaded image/png, ${bytes.length} bytes, sha256 ${sha256}` } }]);

  const draft = await json('GET', '/tenants/' + tenant + '/documents/' + receipt.documentId + '/draft', reviewer);
  expect(draft.json()).toMatchObject({ revision: 1, state: 'needs_review', draft: null, source: receipt.source });
  const list = (await json('GET', '/tenants/' + tenant + '/documents', reviewer)).json<{ items: { documentId: string; source: unknown }[] }>();
  expect(list.items.find(item => item.documentId === receipt.documentId)?.source).toEqual(receipt.source);
  // The private storage key never leaves the API.
  for (const body of [draft.body, JSON.stringify(list), responses[0]!.body]) expect(body).not.toContain(file.storage_key);
  expect((await json('GET', '/tenants/' + tenant + '/documents/' + receipt.documentId + '/draft', viewer)).statusCode).toBe(403);
  expect((await json('GET', '/tenants/' + tenant + '/documents/' + receipt.documentId + '/draft', foreignOwner)).statusCode).toBe(404);

  // A reviewer types the invoice in beside the file and approves it. The approval keeps the file reference.
  const path = '/tenants/' + tenant;
  const supplier = (await json('POST', path + '/suppliers', reviewer, { name: 'Synthetic upload supplier' })).json<{ id: string }>();
  const product = (await json('POST', path + '/products', reviewer, { name: 'Synthetic upload flour', baseUnit: 'g' })).json<{ id: string }>();
  const typed = { supplierId: supplier.id, invoiceNumber: 'UP-1', date: '2026-11-02', currency: 'USD', freightBasis: 'excluded',
    headerDiscount: '0.00', fees: '0.00', total: '10.00', lines: [{ productId: product.id, quantity: '1', unit: 'kg', subtotal: '10.00',
      lineDiscount: '0.00', discountEligible: true, tax: '0.00', taxTreatment: 'recoverable' }] };
  const saved = await app.inject({ method: 'PUT', url: '/api/v1' + path + '/documents/' + receipt.documentId + '/draft',
    headers: { authorization: reviewer }, payload: { expectedRevision: 1, draft: typed } });
  expect(saved.json()).toMatchObject({ revision: 2, source: receipt.source });
  const approved = await app.inject({ method: 'POST', url: '/api/v1' + path + '/documents/' + receipt.documentId + '/approve',
    headers: { authorization: reviewer, 'idempotency-key': randomUUID() }, payload: { expectedRevision: 2, reason: 'Typed from the synthetic file' } });
  expect(approved.statusCode).toBe(200);
  expect(approved.json()).toMatchObject({ state: 'approved', source: receipt.source });

  // The same key with another file is a conflict, and the second file is not kept.
  const conflict = await upload(jpeg(), 'image/jpeg', reviewer, key);
  expect(conflict.statusCode).toBe(409);
  expect(conflict.json()).toMatchObject({ code: 'idempotency_conflict' });
  // The same file under a new key is a second upload, as docs/06 allows.
  expect((await upload(bytes, 'image/png', owner)).statusCode).toBe(202);
  expect(await stored()).toEqual({ files: 2, staging: 0, sources: 2, jobs: 2, documents: 2 });
});

it('refuses unsafe, mismatched and oversized files without storing anything', async () => {
  const before = await stored();
  const puts = hooks.puts;
  const refusals: [Buffer, string, number, string?][] = [
    [pdf('<</OpenAction <</S /JavaScript /JS (app.alert(1))>>>>'), 'application/pdf', 422, 'unsafe_pdf'],
    [pdf('<</Encrypt 9 0 R>>'), 'application/pdf', 422, 'unsafe_pdf'],
    [png(), 'application/pdf', 422, 'file_type_mismatch'],
    [Buffer.from('<svg onload="alert(1)"/>'), 'image/png', 422, 'file_type_mismatch'],
    [png(9000, 9000), 'image/png', 422, 'image_too_large'],
    [jpeg().subarray(0, 20), 'image/jpeg', 422, 'damaged_file'],
    [Buffer.alloc(0), 'application/pdf', 422],
    [pdf(), 'text/html', 415],
    [Buffer.concat([pdf(), Buffer.alloc(10 * 1024 * 1024 + 1 - pdf().length, 0x20)]), 'application/pdf', 413],
  ];
  for (const [bytes, type, code, problem] of refusals) {
    const response = await upload(bytes, type, reviewer);
    expect(response.statusCode, type + ' ' + problem).toBe(code);
    if (problem) expect(response.json()).toMatchObject({ code: problem });
  }
  expect((await upload(pdf(), 'application/pdf', reviewer, null)).statusCode).toBe(422);
  // A file is accepted only on the documents route.
  expect((await upload(pdf(), 'application/pdf', reviewer, randomUUID(), app, '/suppliers')).statusCode).toBe(415);
  expect(await stored()).toEqual(before);
  expect(hooks.puts).toBe(puts);

  // Exactly 10 MiB is allowed. The padding sits before the end-of-file marker, as in a real PDF.
  const body = '%' + ' '.repeat(10 * 1024 * 1024 - pdf('%').length);
  const largest = pdf(body);
  expect(largest.length).toBe(10 * 1024 * 1024);
  expect((await upload(largest, 'application/pdf', reviewer)).statusCode).toBe(202);
});

it('removes the stored file when the database refuses the upload, and fails closed without storage', async () => {
  const before = await stored();
  hooks.failPut = true;
  try {
    const outage = await upload(pdf(), 'application/pdf', reviewer);
    expect(outage.statusCode).toBe(503);
    expect(outage.json()).toMatchObject({ code: 'source_storage_unavailable' });
  } finally {
    hooks.failPut = false;
  }
  expect(await stored()).toEqual(before);

  // The reviewer loses access after the file is written and before the records are: nothing is kept.
  const { rows: [member] } = await fixture.query("SELECT id FROM memberships WHERE tenant_id=$1 AND email='source-reviewer@example.test'", [tenant]);
  hooks.afterPut = async () => { await fixture.query('UPDATE memberships SET active=false WHERE id=$1', [member.id]); };
  try {
    expect((await upload(pdf(), 'application/pdf', reviewer)).statusCode).toBe(404);
  } finally {
    delete hooks.afterPut;
    await fixture.query('UPDATE memberships SET active=true WHERE id=$1', [member.id]);
  }
  expect(await stored()).toEqual(before);

  // Without a configured store the API refuses files and still accepts typed drafts.
  const plain = await createApp(settings);
  await plain.init();
  try {
    const refused = await upload(pdf(), 'application/pdf', reviewer, randomUUID(), plain);
    expect(refused.statusCode).toBe(503);
    expect(refused.json()).toMatchObject({ code: 'source_storage_unavailable' });
    const typed = await plain.inject({ method: 'POST', url: '/api/v1/tenants/' + tenant + '/documents', payload: { mode: 'manual' },
      headers: { authorization: reviewer, 'idempotency-key': randomUUID() } });
    expect(typed.statusCode).toBe(201);
  } finally {
    await plain.close();
  }
  expect(await stored()).toMatchObject({ files: before.files, sources: before.sources, jobs: before.jobs });
});
