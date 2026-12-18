import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { access as exists, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SignJWT } from 'jose';
import pg from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { workerSecret } from '../src/jobs/worker.js';
import { expireSources } from '../src/sources/retention.js';
import { LocalSourceStore } from '../src/sources/store.js';
import { TENANCY, type TenantAccess } from '../src/tenancy/access.js';
import { pdf } from '../../../tests/fixtures/source-files.js';

// Raw invoice files are deleted once they are older than the retention period (docs/06). What people typed in or
// approved stays, and so does the record that the file existed.
const issuer = 'https://retention.example.test';
const audience = 'authenticated';
const keys = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const jwks = { keys: [{ ...keys.publicKey.export({ format: 'jwk' }), kid: 'retention', alg: 'ES256' }] };
const workerToken = randomBytes(32).toString('base64url');

function databaseUrl(variable: string, role: string) {
  const url = new URL(process.env[variable] ?? '');
  if (url.hostname !== '127.0.0.1' || url.username !== role || url.pathname !== '/profitguard') throw new Error('Disposable harness required');
  return url.href;
}

const fixture = new pg.Pool({ connectionString: databaseUrl('T03_FIXTURE_OWNER_URL', 'profitguard_owner') });
const settings = { databaseUrl: databaseUrl('T03_TEST_DATABASE_URL', 'profitguard_app'), issuer, audience, poolSize: 4, jwks };
let root: string;
let store: LocalSourceStore;
let app: Awaited<ReturnType<typeof createApp>>;
let access: TenantAccess;
let owner: string, tenant: string;

async function bearer(email: string) {
  return 'Bearer ' + await new SignJWT({ email, email_verified: true })
    .setSubject(randomUUID()).setIssuer(issuer).setAudience(audience).setExpirationTime('10m')
    .setProtectedHeader({ alg: 'ES256', kid: 'retention' }).sign(keys.privateKey);
}

// An upload whose file was stored `days` ago, with its job in the given state.
async function upload(days: number, job: string, scan = 'clean') {
  const response = await app.inject({ method: 'POST', url: '/api/v1/tenants/' + tenant + '/documents', payload: pdf(),
    headers: { authorization: owner, 'content-type': 'application/pdf', 'idempotency-key': randomUUID() } });
  expect(response.statusCode).toBe(202);
  const { documentId, source } = response.json<{ documentId: string; source: { jobId: string } }>();
  await fixture.query("UPDATE source_files SET created_at = now() - make_interval(days => $2), scan_state = $3, scanned_at = CASE WHEN $3 = 'clean' THEN now() END, scan_engine = CASE WHEN $3 = 'clean' THEN 'ClamAV test' END WHERE document_id = $1", [documentId, days, scan]);
  const error = job === 'failed' ? 'extraction_failed' : null;
  await fixture.query('UPDATE jobs SET state = $2, safe_error = $3 WHERE id = $1', [source.jobId, job, error]);
  const { rows: [file] } = await fixture.query('SELECT storage_key FROM source_files WHERE document_id = $1', [documentId]);
  return { documentId, jobId: source.jobId as string, path: join(root, 'objects', tenant, file.storage_key) };
}

const onDisk = (path: string) => exists(path).then(() => true, () => false);
async function row(documentId: string) {
  return (await fixture.query('SELECT removed_at IS NOT NULL AS removed FROM source_files WHERE document_id = $1', [documentId])).rows[0];
}

beforeAll(async () => {
  const marker = process.env.T03_TEST_RUN_ID;
  const { rows } = await fixture.query("SELECT shobj_description(oid,'pg_database') AS marker FROM pg_database WHERE datname=current_database()");
  if (!marker?.startsWith('profitguard-test-') || rows[0]?.marker !== marker) throw new Error('Fresh harness database required');
  root = await mkdtemp(join(tmpdir(), 'profitguard-retention-'));
  store = new LocalSourceStore(root);
  // The background loop stays off here (no retention setting), so each test runs one pass itself.
  app = await createApp(settings, store, workerSecret(workerToken));
  await app.init();
  access = app.get(TENANCY);
  owner = await bearer('retention-owner@example.test');
  tenant = (await app.inject({ method: 'POST', url: '/api/v1/tenants', headers: { authorization: owner },
    payload: { name: 'Retention workspace', timezone: 'UTC', currency: 'USD' } })).json<{ id: string }>().id;
}, 60_000);

afterAll(async () => {
  // Leave no runnable job or claimed scan for the next test file.
  await fixture.query("UPDATE jobs SET state='failed', safe_error='extraction_failed', lease_hash=NULL, lease_until=NULL, base_revision=NULL WHERE state IN ('queued','extracting')");
  await fixture.query("UPDATE source_files SET scan_until=NULL WHERE scan_state='pending'");
  await app?.close();
  await fixture.end();
  if (root) await rm(root, { recursive: true, force: true });
});

it('deletes files older than the retention period and keeps everything else', async () => {
  const old = await upload(31, 'needs_review');
  const reading = await upload(31, 'queued');
  const recent = await upload(29, 'needs_review');
  const documentsBefore = (await fixture.query('SELECT count(*)::int AS n FROM manual_documents WHERE tenant_id = $1', [tenant])).rows[0].n;

  expect(await expireSources(access, store, 30)).toEqual({ removed: 1 });
  expect(await onDisk(old.path)).toBe(false);
  expect(await row(old.documentId)).toEqual({ removed: true });
  // A file being read right now waits for the next pass; a younger file stays.
  for (const kept of [reading, recent]) {
    expect(await onDisk(kept.path)).toBe(true);
    expect(await row(kept.documentId)).toEqual({ removed: false });
  }
  // The document, its draft and the file's size and checksum stay; the reviewer is told the file is gone.
  expect((await fixture.query('SELECT count(*)::int AS n FROM manual_documents WHERE tenant_id = $1', [tenant])).rows[0].n).toBe(documentsBefore);
  const list = await app.inject({ method: 'GET', url: '/api/v1/tenants/' + tenant + '/documents', headers: { authorization: owner } });
  const item = list.json<{ items: { documentId: string; source: { expired: boolean; sha256: string } | null }[] }>().items.find(entry => entry.documentId === old.documentId);
  expect(item?.source).toMatchObject({ expired: true, sha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
  const { rows: events } = await fixture.query("SELECT actor_issuer, details FROM audit_events WHERE target_id = $1 AND action = 'source_file_expired'", [old.documentId]);
  expect(events).toEqual([{ actor_issuer: 'urn:profitguard:retention', details: { days: 30 } }]);

  // Nothing is left to do, so a second pass changes nothing.
  expect(await expireSources(access, store, 30)).toEqual({ removed: 0 });
}, 30_000);

it('stops reading a file that is gone: no scan, no job and no worker read', async () => {
  const waiting = await upload(40, 'awaiting_scan', 'pending');
  expect(await expireSources(access, store, 30)).toMatchObject({ removed: 1 });
  expect(await onDisk(waiting.path)).toBe(false);
  const { rows: [job] } = await fixture.query('SELECT state, safe_error FROM jobs WHERE id = $1', [waiting.jobId]);
  expect(job).toEqual({ state: 'failed', safe_error: 'source_unavailable' });
  const scans = await access.internal(tx => tx.$queryRaw<{ document_id: string }[]>`SELECT * FROM guard.claim_scan(60)`);
  expect(scans.map(file => file.document_id)).not.toContain(waiting.documentId);
}, 30_000);

it('lets only the API run expiry, and refuses a period outside 1 to 3650 days', async () => {
  const direct = new pg.Client({ connectionString: settings.databaseUrl });
  await direct.connect();
  try {
    await expect(direct.query('UPDATE source_files SET removed_at = now()')).rejects.toMatchObject({ code: '42501' });
  } finally {
    await direct.end();
  }
  for (const days of [0, 3651]) await expect(expireSources(access, store, days)).rejects.toThrow();
}, 30_000);

it('runs a pass by itself when the API starts with a retention period, and stops cleanly', async () => {
  const old = await upload(91, 'failed');
  const automatic = await createApp(settings, store, workerSecret(workerToken), null, { days: 90 });
  await automatic.init();
  try {
    for (let tries = 0; tries < 50 && (await row(old.documentId)).removed === false; tries += 1) await new Promise(done => setTimeout(done, 100));
    expect(await row(old.documentId)).toEqual({ removed: true });
    expect(await onDisk(old.path)).toBe(false);
  } finally {
    await automatic.close();
  }
}, 30_000);
