import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SignJWT } from 'jose';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { workerSecret } from '../src/jobs/worker.js';
import { LocalSourceStore } from '../src/sources/store.js';
import { pdf, png } from '../../../tests/fixtures/source-files.js';

const issuer = 'https://jobs.example.test';
const audience = 'authenticated';
const keys = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const jwks = { keys: [{ ...keys.publicKey.export({ format: 'jwk' }), kid: 'jobs', alg: 'ES256' }] };
const workerToken = randomBytes(32).toString('base64url');

function databaseUrl(variable: string, role: string) {
  const url = new URL(process.env[variable] ?? '');
  if (url.hostname !== '127.0.0.1' || url.username !== role || url.pathname !== '/profitguard') throw new Error('Disposable harness required');
  return url.href;
}

const fixture = new pg.Pool({ connectionString: databaseUrl('T03_FIXTURE_OWNER_URL', 'profitguard_owner') });
const settings = { databaseUrl: databaseUrl('T03_TEST_DATABASE_URL', 'profitguard_app'), issuer, audience, poolSize: 6, jwks };
let root: string;
let app: Awaited<ReturnType<typeof createApp>>;
let reviewer: string, tenant: string;
type Claim = { jobId: string; leaseVersion: number; leaseToken: string; leaseUntil: string; attempt: number; mediaType: string };

async function bearer(email: string) {
  return 'Bearer ' + await new SignJWT({ email, email_verified: true })
    .setSubject(randomUUID()).setIssuer(issuer).setAudience(audience).setExpirationTime('10m')
    .setProtectedHeader({ alg: 'ES256', kid: 'jobs' }).sign(keys.privateKey);
}

function worker(path: string, body: object = {}, auth = 'Worker ' + workerToken, target = app) {
  return target.inject({ method: 'POST', url: '/api/v1/internal/jobs' + path, payload: body, headers: { authorization: auth } });
}

function user(method: 'GET' | 'POST' | 'PUT', path: string, body?: object, key?: string) {
  return app.inject({ method, url: '/api/v1/tenants/' + tenant + path, ...(body ? { payload: body } : {}),
    headers: { authorization: reviewer, ...(key ? { 'idempotency-key': key } : {}) } });
}

// Upload a synthetic file, then stand in for the scanner (tested in scans.integration): mark it clean and queue its job.
async function queuedUpload(bytes = pdf()) {
  const upload = await app.inject({ method: 'POST', url: '/api/v1/tenants/' + tenant + '/documents', payload: bytes,
    headers: { authorization: reviewer, 'content-type': 'application/pdf', 'idempotency-key': randomUUID() } });
  expect(upload.statusCode).toBe(202);
  const { documentId, source } = upload.json<{ documentId: string; source: { jobId: string } }>();
  await fixture.query("UPDATE source_files SET scan_state='clean', scanned_at=now(), scan_engine='ClamAV test' WHERE document_id=$1", [documentId]);
  await fixture.query("UPDATE jobs SET state='queued' WHERE id=$1", [source.jobId]);
  return { documentId, jobId: source.jobId };
}

async function claim() {
  const response = await worker('/claim');
  expect(response.statusCode).toBe(200);
  return response.json<{ job: Claim | null }>().job;
}

const lease = (job: Claim) => ({ leaseVersion: job.leaseVersion, leaseToken: job.leaseToken });
async function job(id: string) {
  return (await fixture.query('SELECT state, attempts, lease_version::int AS version, safe_error, lease_hash IS NOT NULL AS leased FROM jobs WHERE id=$1', [id])).rows[0];
}

const proposal = {
  supplierId: null, invoiceNumber: 'OCR-7', date: '2026-11-03', currency: 'USD', freightBasis: null, headerDiscount: null, fees: null,
  total: '12.50', lines: [{ productId: null, quantity: '5', unit: 'kg', subtotal: '12.50', lineDiscount: null, discountEligible: null,
    tax: null, taxTreatment: null }],
};
const evidence = [['invoiceNumber', 'Invoice No: OCR-7'], ['date', 'Date: 2026-11-03'], ['currency', 'Total USD 12.50'],
  ['total', 'Total USD 12.50'], ['lines.0', 'Rice  5  kg  12.50']].map(([field, text], index) => ({ field, lineId: 'p1-l' + (index + 1), text }));

beforeAll(async () => {
  const marker = process.env.T03_TEST_RUN_ID;
  const { rows } = await fixture.query("SELECT shobj_description(oid,'pg_database') AS marker FROM pg_database WHERE datname=current_database()");
  if (!marker?.startsWith('profitguard-test-') || rows[0]?.marker !== marker) throw new Error('Fresh harness database required');
  root = await mkdtemp(join(tmpdir(), 'profitguard-jobs-'));
  app = await createApp(settings, new LocalSourceStore(root), workerSecret(workerToken));
  await app.init();
  reviewer = await bearer('jobs-owner@example.test');
  tenant = (await app.inject({ method: 'POST', url: '/api/v1/tenants', headers: { authorization: reviewer },
    payload: { name: 'Jobs workspace', timezone: 'Asia/Colombo', currency: 'USD' } })).json<{ id: string }>().id;
});

// Each test starts with no runnable job left by another.
beforeEach(async () => { await fixture.query("UPDATE jobs SET state='failed', safe_error='extraction_failed', lease_hash=NULL, lease_until=NULL, base_revision=NULL WHERE state IN ('queued','extracting')"); });

afterAll(async () => {
  await app?.close();
  await fixture.end();
  if (root) await rm(root, { recursive: true, force: true });
});

it('serves the worker routes only to the worker, and never claims a file that is not scanned clean', async () => {
  const plain = await createApp(settings);
  await plain.init();
  try {
    expect((await worker('/claim', {}, 'Worker ' + workerToken, plain)).statusCode).toBe(404);
  } finally {
    await plain.close();
  }
  expect((await worker('/claim', {}, 'Worker ' + randomBytes(32).toString('base64url'))).statusCode).toBe(401);
  expect((await worker('/claim', {}, reviewer)).statusCode).toBe(401);
  expect((await worker('/claim', {}, '')).statusCode).toBe(401);

  // An upload waits for the scan; nothing claims it.
  const waiting = await app.inject({ method: 'POST', url: '/api/v1/tenants/' + tenant + '/documents', payload: png(),
    headers: { authorization: reviewer, 'content-type': 'image/png', 'idempotency-key': randomUUID() } });
  const waitingJob = waiting.json<{ source: { jobId: string } }>().source.jobId;
  expect(await claim()).toBeNull();
  // A queued job whose file is not clean is a fault: it goes back to waiting and is not read.
  await fixture.query("UPDATE jobs SET state='queued' WHERE id=$1", [waitingJob]);
  expect(await claim()).toBeNull();
  expect(await job(waitingJob)).toMatchObject({ state: 'awaiting_scan', attempts: 0, leased: false });
});

it('leases a job to one worker, serves its file and records a proposal for a person to review', async () => {
  const bytes = pdf('1 0 obj <</Type /Catalog>> endobj % OCR-7');
  const { documentId, jobId } = await queuedUpload(bytes);
  const claims = (await Promise.all([worker('/claim'), worker('/claim'), worker('/claim')])).map(response => response.json<{ job: Claim | null }>().job);
  const leased = claims.filter((entry): entry is Claim => entry !== null);
  expect(leased).toHaveLength(1);
  const current = leased[0]!;
  expect(current).toMatchObject({ jobId, leaseVersion: 1, attempt: 1, mediaType: 'application/pdf', schemaVersion: 1 });
  // Only a hash of the token is stored.
  const { rows: [stored] } = await fixture.query('SELECT lease_hash FROM jobs WHERE id=$1', [jobId]);
  expect(stored.lease_hash).not.toContain(current.leaseToken);

  const renewed = await worker('/' + jobId + '/heartbeat', lease(current));
  expect(renewed.statusCode).toBe(200);
  const source = await worker('/' + jobId + '/source', lease(current));
  expect(source.statusCode).toBe(200);
  expect(source.headers['content-type']).toBe('application/octet-stream');
  expect(source.rawPayload).toEqual(bytes);
  expect((await worker('/' + jobId + '/source', { ...lease(current), leaseToken: randomBytes(32).toString('base64url') })).statusCode).toBe(409);

  // The worker cannot link suppliers, products or pack sizes; deterministic matching and a person do that.
  const linked = await worker('/' + jobId + '/result', { ...lease(current), operationId: randomUUID(), draft: { ...proposal, supplierId: randomUUID() }, evidence });
  expect(linked.statusCode).toBe(422);
  const operationId = randomUUID();
  const done = await worker('/' + jobId + '/result', { ...lease(current), operationId, draft: proposal, evidence });
  expect(done.json()).toEqual({ state: 'needs_review' });
  // A lost response is retried with the same operation and gets the same answer; a different payload conflicts.
  expect((await worker('/' + jobId + '/result', { ...lease(current), operationId, draft: proposal, evidence })).json()).toEqual({ state: 'needs_review' });
  expect((await worker('/' + jobId + '/result', { ...lease(current), operationId, draft: { ...proposal, total: '99.00' }, evidence })).statusCode).toBe(409);
  expect((await worker('/' + jobId + '/heartbeat', lease(current))).statusCode).toBe(409);

  const record = (await user('GET', '/documents/' + documentId + '/draft')).json<{ revision: number; state: string; draft: unknown; source: object }>();
  expect(record).toMatchObject({ revision: 2, state: 'needs_review', draft: proposal, evidence, source: { job: 'needs_review', jobError: null } });
  const { rows: drafts } = await fixture.query('SELECT revision FROM manual_drafts WHERE document_id=$1 ORDER BY revision', [documentId]);
  expect(drafts.map(row => row.revision)).toEqual([1, 2]);
  const { rows: events } = await fixture.query("SELECT actor_issuer, details FROM audit_events WHERE target_id=$1 AND action='extraction_proposed'", [documentId]);
  expect(events).toEqual([{ actor_issuer: 'urn:profitguard:worker', details: { jobId, revision: 2 } }]);
  // The proposal is only a draft: nothing is approved and no invoice exists until a person approves it.
  expect((await fixture.query('SELECT 1 FROM invoices WHERE id=$1', [documentId])).rows).toHaveLength(0);
  expect(await job(jobId)).toMatchObject({ state: 'needs_review', attempts: 1, leased: false });
});

// AI-02 (docs/10): a result with missing, extra or invented evidence is refused and the draft stays for manual entry.
it('keeps the words behind each proposed value until a person changes it', async () => {
  const { documentId, jobId } = await queuedUpload();
  const current = (await claim())!;
  const send = (body: object) => worker('/' + jobId + '/result', { ...lease(current), operationId: randomUUID(), draft: proposal, ...body });
  // Every stated value needs exactly one quoted line, and no line may speak for a value that is empty.
  for (const wrong of [undefined, [], evidence.slice(1), [...evidence, evidence[0]], [...evidence, { ...evidence[0], field: 'fees' }],
    evidence.map(item => ({ ...item, lineId: 'p1-l2; drop' })), evidence.map(item => ({ ...item, text: '' }))])
    expect((await send({ evidence: wrong })).statusCode).toBe(422);
  expect((await fixture.query('SELECT 1 FROM manual_drafts WHERE document_id=$1', [documentId])).rows).toHaveLength(1);
  const operationId = randomUUID();
  expect((await send({ operationId, evidence })).statusCode).toBe(200);
  // A retry that quotes something else is a different result.
  expect((await send({ operationId, evidence: evidence.map(item => ({ ...item, text: 'Something else' })) })).statusCode).toBe(409);

  const draft = '/documents/' + documentId + '/draft';
  const fields = (response: { json: () => unknown }) => (response.json() as { evidence: { field: string }[] }).evidence.map(item => item.field);
  const line = proposal.lines[0]!;
  const edited = await user('PUT', draft, { expectedRevision: 2, draft: { ...proposal, total: '13.00' } });
  expect(edited.statusCode).toBe(200);
  expect(fields(await user('GET', draft))).toEqual(['invoiceNumber', 'date', 'currency', 'lines.0']);
  const change = async (expectedRevision: number, lines: object[]) =>
    expect((await user('PUT', draft, { expectedRevision, draft: { ...proposal, lines } })).statusCode).toBe(200);
  // Adding what the file left out keeps the line's words; changing what was read, or removing the line, does not.
  await change(3, [{ ...line, mappingId: null, taxTreatment: 'recoverable' }]);
  expect(fields(await user('GET', draft))).toEqual(evidence.map(item => item.field));
  await change(4, []);
  expect(fields(await user('GET', draft))).toEqual(['invoiceNumber', 'date', 'currency', 'total']);
  await change(5, [{ ...line, quantity: '6' }]);
  expect(fields(await user('GET', draft))).toEqual(['invoiceNumber', 'date', 'currency', 'total']);
  // The quoted lines themselves are part of the history: the app's own role cannot change them.
  const { rows } = await fixture.query("SELECT has_table_privilege('profitguard_app', 'manual_drafts', 'UPDATE') AS allowed");
  expect(rows).toEqual([{ allowed: false }]);
});

// JOB-02 (docs/10): after a lease expires the job is claimed again and the old lease can no longer write.
it('fences out an expired lease and stops after the second attempt', async () => {
  const { jobId } = await queuedUpload();
  const first = (await claim())!;
  await fixture.query("UPDATE jobs SET lease_until = now() - interval '1 minute' WHERE id=$1", [jobId]);
  expect((await worker('/' + jobId + '/heartbeat', lease(first))).statusCode).toBe(409);
  const second = (await claim())!;
  expect(second).toMatchObject({ jobId, leaseVersion: 2, attempt: 2 });
  // The first worker comes back late: its result is refused and changes nothing.
  const late = await worker('/' + jobId + '/result', { ...lease(first), operationId: randomUUID(), draft: proposal, evidence });
  expect(late.statusCode).toBe(409);
  expect(late.json()).toMatchObject({ code: 'lease_lost' });
  await fixture.query("UPDATE jobs SET lease_until = now() - interval '1 minute' WHERE id=$1", [jobId]);
  expect(await claim()).toBeNull();
  expect(await job(jobId)).toMatchObject({ state: 'failed', safe_error: 'lease_expired', attempts: 2, version: 2, leased: false });
});

it('retries a transient failure once after a delay, then fails for manual entry', async () => {
  const { documentId, jobId } = await queuedUpload();
  const first = (await claim())!;
  const operationId = randomUUID();
  const retry = { ...lease(first), operationId, error: 'timeout', retryable: true };
  expect((await worker('/' + jobId + '/failure', retry)).json()).toEqual({ state: 'queued' });
  expect((await worker('/' + jobId + '/failure', retry)).json()).toEqual({ state: 'queued' });
  // The retry waits for its delay.
  expect(await claim()).toBeNull();
  await fixture.query("UPDATE jobs SET available_at = now() - interval '1 second' WHERE id=$1", [jobId]);
  const second = (await claim())!;
  expect(second.attempt).toBe(2);
  expect((await worker('/' + jobId + '/failure', { ...lease(second), operationId: randomUUID(), error: 'timeout', retryable: true })).json())
    .toEqual({ state: 'failed' });
  expect(await job(jobId)).toMatchObject({ state: 'failed', safe_error: 'timeout', attempts: 2 });
  // A person can still type the invoice in.
  const record = (await user('GET', '/documents/' + documentId + '/draft')).json<{ revision: number; source: object }>();
  expect(record).toMatchObject({ revision: 1, source: { job: 'failed', jobError: 'timeout' } });
  expect((await user('PUT', '/documents/' + documentId + '/draft', { expectedRevision: 1, draft: proposal })).statusCode).toBe(200);
});

it('drops a proposal when a person changed the draft while it was being read', async () => {
  const { documentId, jobId } = await queuedUpload();
  const current = (await claim())!;
  const typed = { ...proposal, invoiceNumber: 'TYPED-1' };
  expect((await user('PUT', '/documents/' + documentId + '/draft', { expectedRevision: 1, draft: typed })).statusCode).toBe(200);
  expect((await worker('/' + jobId + '/result', { ...lease(current), operationId: randomUUID(), draft: proposal, evidence })).json()).toEqual({ state: 'failed' });
  expect(await job(jobId)).toMatchObject({ state: 'failed', safe_error: 'document_changed' });
  const record = (await user('GET', '/documents/' + documentId + '/draft')).json<{ revision: number; invoiceNumber: string }>();
  expect(record).toMatchObject({ revision: 2, invoiceNumber: 'TYPED-1' });

  // A job whose draft a person edited before any claim fails instead of running, so it never replaces their work.
  const other = await queuedUpload();
  expect((await user('PUT', '/documents/' + other.documentId + '/draft', { expectedRevision: 1, draft: typed })).statusCode).toBe(200);
  expect(await claim()).toBeNull();
  expect(await job(other.jobId)).toMatchObject({ state: 'failed', safe_error: 'document_changed', attempts: 0 });
});
