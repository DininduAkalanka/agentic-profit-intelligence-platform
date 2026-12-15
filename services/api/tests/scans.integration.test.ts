import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SignJWT } from 'jose';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { workerSecret } from '../src/jobs/worker.js';
import { LocalSourceStore } from '../src/sources/store.js';
import { TENANCY, type TenantAccess } from '../src/tenancy/access.js';
import { Clamd } from '../src/scans/clamd.js';
import { scanOnce, type ScanSettings } from '../src/scans/scanner.js';
import { pdf, png } from '../../../tests/fixtures/source-files.js';
import { fakeClamd, freshVersion, type FakeClamd } from '../../../tests/fixtures/fake-clamd.js';

const issuer = 'https://scans.example.test';
const audience = 'authenticated';
const keys = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const jwks = { keys: [{ ...keys.publicKey.export({ format: 'jwk' }), kid: 'scans', alg: 'ES256' }] };
const workerToken = randomBytes(32).toString('base64url');

function databaseUrl(variable: string, role: string) {
  const url = new URL(process.env[variable] ?? '');
  if (url.hostname !== '127.0.0.1' || url.username !== role || url.pathname !== '/profitguard') throw new Error('Disposable harness required');
  return url.href;
}

const fixture = new pg.Pool({ connectionString: databaseUrl('T03_FIXTURE_OWNER_URL', 'profitguard_owner') });
const settings = { databaseUrl: databaseUrl('T03_TEST_DATABASE_URL', 'profitguard_app'), issuer, audience, poolSize: 6, jwks };
let root: string;
let store: LocalSourceStore;
let app: Awaited<ReturnType<typeof createApp>>;
let access: TenantAccess;
let fake: FakeClamd;
let scan: ScanSettings;
let reviewer: string, tenant: string;

async function bearer(email: string) {
  return 'Bearer ' + await new SignJWT({ email, email_verified: true })
    .setSubject(randomUUID()).setIssuer(issuer).setAudience(audience).setExpirationTime('10m')
    .setProtectedHeader({ alg: 'ES256', kid: 'scans' }).sign(keys.privateKey);
}

async function upload(bytes: Buffer = pdf(), type = 'application/pdf') {
  const response = await app.inject({ method: 'POST', url: '/api/v1/tenants/' + tenant + '/documents', payload: bytes,
    headers: { authorization: reviewer, 'content-type': type, 'idempotency-key': randomUUID() } });
  expect(response.statusCode).toBe(202);
  const { documentId, source } = response.json<{ documentId: string; source: { jobId: string } }>();
  return { documentId, jobId: source.jobId };
}

async function state(documentId: string) {
  return (await fixture.query(`SELECT f.scan_state, f.scan_attempts, f.scan_engine, f.scan_until IS NOT NULL AS leased, j.state AS job,
    j.safe_error FROM source_files f JOIN jobs j ON j.tenant_id=f.tenant_id AND j.document_id=f.document_id WHERE f.document_id=$1`, [documentId])).rows[0];
}

async function shown(documentId: string) {
  const response = await app.inject({ method: 'GET', url: '/api/v1/tenants/' + tenant + '/documents/' + documentId + '/draft', headers: { authorization: reviewer } });
  return response.json<{ source: { scan: string; job: string; jobError: string | null } }>().source;
}

async function events(documentId: string) {
  return (await fixture.query('SELECT action, actor_issuer, details FROM audit_events WHERE target_id=$1 AND actor_issuer=$2 ORDER BY created_at',
    [documentId, 'urn:profitguard:scanner'])).rows;
}

beforeAll(async () => {
  const marker = process.env.T03_TEST_RUN_ID;
  const { rows } = await fixture.query("SELECT shobj_description(oid,'pg_database') AS marker FROM pg_database WHERE datname=current_database()");
  if (!marker?.startsWith('profitguard-test-') || rows[0]?.marker !== marker) throw new Error('Fresh harness database required');
  root = await mkdtemp(join(tmpdir(), 'profitguard-scans-'));
  store = new LocalSourceStore(root);
  fake = await fakeClamd();
  scan = { clamd: new Clamd('127.0.0.1', fake.port, 2_000), maxSignatureAgeHours: 72 };
  // The background loop stays off here (no scan settings), so each test drives one scan at a time.
  app = await createApp(settings, store, workerSecret(workerToken));
  await app.init();
  access = app.get(TENANCY);
  reviewer = await bearer('scans-owner@example.test');
  tenant = (await app.inject({ method: 'POST', url: '/api/v1/tenants', headers: { authorization: reviewer },
    payload: { name: 'Scans workspace', timezone: 'Asia/Colombo', currency: 'USD' } })).json<{ id: string }>().id;
});

// Each test starts with no file waiting from another.
beforeEach(async () => {
  fake.version = freshVersion();
  fake.verdict = () => 'stream: OK';
  fake.scanned = [];
  await fixture.query("UPDATE source_files SET scan_state='failed', scan_until=NULL, scanned_at=now() WHERE scan_state='pending'");
});

afterAll(async () => {
  await app?.close();
  await fake?.close();
  await fixture.end();
  if (root) await rm(root, { recursive: true, force: true });
});

it('scans a file clean, queues its job for the worker and records who checked it', async () => {
  const bytes = pdf('1 0 obj <</Type /Catalog>> endobj % scan-clean');
  const { documentId, jobId } = await upload(bytes);
  expect(await shown(documentId)).toMatchObject({ scan: 'pending', job: 'awaiting_scan' });

  expect(await scanOnce(access, store, scan)).toBe('clean');
  expect(fake.scanned).toEqual([bytes]);
  expect(await state(documentId)).toMatchObject({ scan_state: 'clean', scan_attempts: 1, scan_engine: 'ClamAV 1.5.5/27850', leased: false,
    job: 'queued', safe_error: null });
  expect(await shown(documentId)).toMatchObject({ scan: 'clean', job: 'queued', jobError: null });
  expect(await events(documentId)).toEqual([{ action: 'source_scanned', actor_issuer: 'urn:profitguard:scanner', details: { engine: 'ClamAV 1.5.5/27850' } }]);

  // Now the worker can lease it.
  const claimed = await app.inject({ method: 'POST', url: '/api/v1/internal/jobs/claim', payload: {}, headers: { authorization: 'Worker ' + workerToken } });
  expect(claimed.json<{ job: { jobId: string } | null }>().job?.jobId).toBe(jobId);
  expect(await scanOnce(access, store, scan)).toBe('idle');
});

it('blocks an infected file for good: its job fails and no worker can claim or read it', async () => {
  const { documentId } = await upload(png(), 'image/png');
  fake.verdict = () => 'stream: Win.Test.EICAR_HDB-1 FOUND';
  expect(await scanOnce(access, store, scan)).toBe('infected');
  expect(await state(documentId)).toMatchObject({ scan_state: 'infected', job: 'failed', safe_error: 'source_infected', leased: false });
  expect(await shown(documentId)).toMatchObject({ scan: 'infected', job: 'failed', jobError: 'source_infected' });
  expect(await events(documentId)).toMatchObject([{ action: 'source_blocked',
    details: { engine: 'ClamAV 1.5.5/27850', signature: 'Win.Test.EICAR_HDB-1' } }]);
  const claimed = await app.inject({ method: 'POST', url: '/api/v1/internal/jobs/claim', payload: {}, headers: { authorization: 'Worker ' + workerToken } });
  expect(claimed.json<{ job: unknown }>().job).toBeNull();
  // The draft stays, so a person can still type the invoice in.
  const document = await app.inject({ method: 'GET', url: '/api/v1/tenants/' + tenant + '/documents/' + documentId + '/draft', headers: { authorization: reviewer } });
  expect(document.json()).toMatchObject({ state: 'needs_review' });
  expect(await scanOnce(access, store, scan)).toBe('idle');
});

it('retries a scanner error with a delay, then sends the file to manual entry after three attempts', async () => {
  const { documentId } = await upload();
  fake.verdict = () => 'Can\'t allocate memory ERROR';
  expect(await scanOnce(access, store, scan)).toBe('retry');
  expect(await state(documentId)).toMatchObject({ scan_state: 'pending', scan_attempts: 1, leased: false, job: 'awaiting_scan' });
  // Not due again yet.
  expect(await scanOnce(access, store, scan)).toBe('idle');
  await fixture.query('UPDATE source_files SET scan_after=now() WHERE document_id=$1', [documentId]);
  expect(await scanOnce(access, store, scan)).toBe('retry');
  await fixture.query('UPDATE source_files SET scan_after=now() WHERE document_id=$1', [documentId]);
  expect(await scanOnce(access, store, scan)).toBe('failed');
  expect(await state(documentId)).toMatchObject({ scan_state: 'failed', scan_attempts: 3, job: 'failed', safe_error: 'scan_failed' });
  expect(await shown(documentId)).toMatchObject({ scan: 'failed', jobError: 'scan_failed' });
  expect(await events(documentId)).toMatchObject([{ action: 'source_scan_failed', details: { attempts: 3 } }]);
});

it('claims nothing while the scanner is down or its signatures are old, so no attempt is spent', async () => {
  const { documentId } = await upload();
  fake.version = freshVersion(new Date(Date.now() - 73 * 3_600_000));
  expect(await scanOnce(access, store, scan)).toBe('stale_signatures');
  const offline = { ...scan, clamd: new Clamd('127.0.0.1', 1, 500) };
  expect(await scanOnce(access, store, offline)).toBe('unavailable');
  expect(await state(documentId)).toMatchObject({ scan_state: 'pending', scan_attempts: 0, leased: false });
  expect(fake.scanned).toEqual([]);
});

it('treats a missing file as a scan failure, never as clean', async () => {
  const { documentId } = await upload();
  await rm(join(root, 'objects', tenant), { recursive: true, force: true });
  expect(await scanOnce(access, store, scan)).toBe('retry');
  expect(await state(documentId)).toMatchObject({ scan_state: 'pending', scan_attempts: 1 });
});

it('fences scan leases: one claim per file, and an expired or old lease cannot record a verdict', async () => {
  const { documentId } = await upload();
  const claims = await Promise.all([1, 2, 3].map(() => fixture.query('SELECT * FROM guard.claim_scan(60)')));
  const claimed = claims.flatMap(result => result.rows);
  expect(claimed).toHaveLength(1);
  const [lease] = claimed;
  // Expired: the API stopped mid-scan.
  await fixture.query("UPDATE source_files SET scan_until=now() - interval '1 second' WHERE document_id=$1", [documentId]);
  const record = (version: number, verdict = 'clean') => fixture.query('SELECT guard.record_scan($1,$2,$3,$4,$5,NULL) AS result',
    [lease.tenant_id, documentId, version, verdict, 'ClamAV 1.5.5/27850']);
  expect((await record(Number(lease.scan_version))).rows[0].result).toBe('stale');
  // The next claim takes the file again under a new version; the old one stays fenced out.
  const [again] = (await fixture.query('SELECT * FROM guard.claim_scan(60)')).rows;
  expect(Number(again.scan_version)).toBe(Number(lease.scan_version) + 1);
  expect((await record(Number(lease.scan_version))).rows[0].result).toBe('stale');
  expect((await record(Number(again.scan_version))).rows[0].result).toBe('clean');
  // A verdict must be well formed.
  await expect(fixture.query('SELECT guard.record_scan($1,$2,1,$3,$4,NULL)', [lease.tenant_id, documentId, 'infected', 'e'])).rejects.toThrow(/invalid scan verdict/);
  await expect(fixture.query('SELECT guard.record_scan($1,$2,1,$3,NULL,NULL)', [lease.tenant_id, documentId, 'clean'])).rejects.toThrow(/invalid scan verdict/);
});

it('sends a file to manual entry when the API stops mid-scan three times', async () => {
  const { documentId } = await upload();
  for (let attempt = 1; attempt <= 3; attempt++) {
    const claimed = (await fixture.query('SELECT * FROM guard.claim_scan(60)')).rows;
    expect(claimed).toHaveLength(1);
    // The lease runs out without a verdict, as when the API is stopped while scanning.
    await fixture.query("UPDATE source_files SET scan_until=now() - interval '1 second' WHERE document_id=$1", [documentId]);
  }
  expect((await fixture.query('SELECT * FROM guard.claim_scan(60)')).rows).toEqual([]);
  expect(await state(documentId)).toMatchObject({ scan_state: 'failed', scan_attempts: 3, leased: false, job: 'failed', safe_error: 'scan_failed' });
  expect(await events(documentId)).toMatchObject([{ action: 'source_scan_failed', details: { attempts: 3 } }]);
});

it('lets only the runtime role run the scanner functions, and keeps the audit helper private', async () => {
  const { rows } = await fixture.query(`SELECT p.proname, has_function_privilege('profitguard_app', p.oid, 'EXECUTE') AS app,
    has_function_privilege('public', p.oid, 'EXECUTE') AS everyone FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
    WHERE n.nspname='guard' AND p.proname IN ('claim_scan','record_scan','scanner_event','end_scan') ORDER BY 1`);
  expect(rows).toEqual([
    { proname: 'claim_scan', app: true, everyone: false }, { proname: 'end_scan', app: false, everyone: false },
    { proname: 'record_scan', app: true, everyone: false }, { proname: 'scanner_event', app: false, everyone: false }]);
});

// Queue times come from the database clock, so an API clock that runs ahead cannot hold work back.
it('scans at once even when the API clock is ahead of the database clock', async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 300_000 });
  let documentId: string;
  try {
    ({ documentId } = await upload());
  } finally {
    vi.useRealTimers();
  }
  expect(await scanOnce(access, store, scan)).toBe('clean');
  expect(await state(documentId)).toMatchObject({ scan_state: 'clean', job: 'queued' });
  const claimed = await app.inject({ method: 'POST', url: '/api/v1/internal/jobs/claim', payload: {}, headers: { authorization: 'Worker ' + workerToken } });
  expect(claimed.json<{ job: unknown }>().job).not.toBeNull();
});

it('runs in the background when the API is given a scanner', async () => {
  const scanning = await createApp(settings, store, workerSecret(workerToken), scan);
  await scanning.init();
  try {
    const { documentId } = await upload();
    for (let tries = 0; tries < 50 && (await state(documentId)).scan_state === 'pending'; tries++) await new Promise(resolve => setTimeout(resolve, 100));
    expect(await state(documentId)).toMatchObject({ scan_state: 'clean', job: 'queued' });
  } finally {
    await scanning.close();
  }
});
