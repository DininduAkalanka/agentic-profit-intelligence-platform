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
import { pdf } from '../../../tests/fixtures/source-files.js';

// QUOTA-01 (docs/10) and the reservation route of docs/16: a model call is paid for before it happens, and once a
// workspace or a document has used its allowance, the job stops before any inference.
const issuer = 'https://quota.example.test';
const audience = 'authenticated';
const keys = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const jwks = { keys: [{ ...keys.publicKey.export({ format: 'jwk' }), kid: 'quota', alg: 'ES256' }] };
const workerToken = randomBytes(32).toString('base64url');
const DAY = 24_000;

function databaseUrl(variable: string, role: string) {
  const url = new URL(process.env[variable] ?? '');
  if (url.hostname !== '127.0.0.1' || url.username !== role || url.pathname !== '/profitguard') throw new Error('Disposable harness required');
  return url.href;
}

const fixture = new pg.Pool({ connectionString: databaseUrl('T03_FIXTURE_OWNER_URL', 'profitguard_owner') });
const settings = { databaseUrl: databaseUrl('T03_TEST_DATABASE_URL', 'profitguard_app'), issuer, audience, poolSize: 6, jwks };
let root: string;
let app: Awaited<ReturnType<typeof createApp>>;
let owner: string;
type Claim = { jobId: string; leaseVersion: number; leaseToken: string };
type Target = Awaited<ReturnType<typeof createApp>>;

async function bearer(email: string) {
  return 'Bearer ' + await new SignJWT({ email, email_verified: true })
    .setSubject(randomUUID()).setIssuer(issuer).setAudience(audience).setExpirationTime('10m')
    .setProtectedHeader({ alg: 'ES256', kid: 'quota' }).sign(keys.privateKey);
}

function worker(path: string, body: object = {}, target: Target = app) {
  return target.inject({ method: 'POST', url: '/api/v1/internal/jobs' + path, payload: body, headers: { authorization: 'Worker ' + workerToken } });
}

async function workspace(name: string) {
  const response = await app.inject({ method: 'POST', url: '/api/v1/tenants', headers: { authorization: owner },
    payload: { name, timezone: 'UTC', currency: 'USD' } });
  expect(response.statusCode).toBe(201);
  return response.json<{ id: string }>().id;
}

// Upload a synthetic file and stand in for the scanner, as jobs.integration does.
async function queued(tenant: string) {
  const upload = await app.inject({ method: 'POST', url: '/api/v1/tenants/' + tenant + '/documents', payload: pdf(),
    headers: { authorization: owner, 'content-type': 'application/pdf', 'idempotency-key': randomUUID() } });
  expect(upload.statusCode).toBe(202);
  const { documentId, source } = upload.json<{ documentId: string; source: { jobId: string } }>();
  await fixture.query("UPDATE source_files SET scan_state='clean', scanned_at=now(), scan_engine='ClamAV test' WHERE document_id=$1", [documentId]);
  await fixture.query("UPDATE jobs SET state='queued' WHERE id=$1", [source.jobId]);
  return { documentId, jobId: source.jobId };
}

async function claim(target: Target = app) {
  const response = await worker('/claim', {}, target);
  expect(response.statusCode).toBe(200);
  const job = response.json<{ job: Claim | null }>().job;
  if (!job) throw new Error('nothing to claim');
  return job;
}

const lease = (job: Claim) => ({ leaseVersion: job.leaseVersion, leaseToken: job.leaseToken });
const reserve = (job: Claim, tokens = 8000, operationId: string = randomUUID(), target: Target = app) =>
  worker('/' + job.jobId + '/reserve', { ...lease(job), operationId, tokens }, target);
async function state(jobId: string) {
  return (await fixture.query('SELECT state, lease_hash IS NOT NULL AS leased FROM jobs WHERE id=$1', [jobId])).rows[0];
}
async function reserved(tenant: string) {
  return (await fixture.query('SELECT coalesce(sum(reserved), 0)::int AS total FROM quota_windows WHERE tenant_id=$1', [tenant])).rows[0].total;
}

beforeAll(async () => {
  const marker = process.env.T03_TEST_RUN_ID;
  const { rows } = await fixture.query("SELECT shobj_description(oid,'pg_database') AS marker FROM pg_database WHERE datname=current_database()");
  if (!marker?.startsWith('profitguard-test-') || rows[0]?.marker !== marker) throw new Error('Fresh harness database required');
  root = await mkdtemp(join(tmpdir(), 'profitguard-quota-'));
  app = await createApp(settings, new LocalSourceStore(root), { ...workerSecret(workerToken), tokensPerWorkspaceDay: DAY });
  await app.init();
  owner = await bearer('quota-owner@example.test');
}, 60_000);

// Each test starts with no runnable job left by another file or test.
beforeEach(async () => { await fixture.query("UPDATE jobs SET state='failed', safe_error='extraction_failed', lease_hash=NULL, lease_until=NULL, base_revision=NULL WHERE state IN ('queued','extracting')"); });

afterAll(async () => {
  await app?.close();
  await fixture.end();
  if (root) await rm(root, { recursive: true, force: true });
});

it('QUOTA-01: concurrent reservations past the workspace limit are blocked before any inference', async () => {
  const tenant = await workspace('Quota race workspace');
  const uploads = [];
  for (let index = 0; index < 4; index += 1) uploads.push(await queued(tenant));
  const jobs = [await claim(), await claim(), await claim(), await claim()];

  const answers = await Promise.all(jobs.map(job => reserve(job)));
  expect(answers.map(answer => answer.statusCode)).toEqual([200, 200, 200, 200]);
  const outcomes = answers.map(answer => answer.json<{ outcome: string; tokens: number }>());
  expect(outcomes.filter(outcome => outcome.outcome === 'granted')).toHaveLength(3);
  expect(outcomes.filter(outcome => outcome.outcome === 'quota_blocked')).toEqual([{ outcome: 'quota_blocked', tokens: 0 }]);
  // Exactly the limit was handed out, never more.
  expect(await reserved(tenant)).toBe(DAY);

  const blocked = jobs[outcomes.findIndex(outcome => outcome.outcome === 'quota_blocked')]!;
  expect(await state(blocked.jobId)).toEqual({ state: 'quota_blocked', leased: false });
  // Its lease ended with the block: it can no longer read the file or report anything.
  expect((await worker('/' + blocked.jobId + '/source', lease(blocked))).statusCode).toBe(409);
  expect((await worker('/' + blocked.jobId + '/failure', { ...lease(blocked), operationId: randomUUID(), error: 'timeout', retryable: true })).statusCode).toBe(409);
  // The document stays open for a person to type in, and the block is in the audit log.
  const document = uploads.find(upload => upload.jobId === blocked.jobId)!.documentId;
  const { rows: [doc] } = await fixture.query('SELECT state, revision FROM manual_documents WHERE id=$1', [document]);
  expect(doc).toEqual({ state: 'needs_review', revision: 1 });
  const { rows: events } = await fixture.query("SELECT details->>'jobId' AS job FROM audit_events WHERE tenant_id=$1 AND action='extraction_quota_blocked'", [tenant]);
  expect(events).toEqual([{ job: blocked.jobId }]);
  // A blocked job is not claimed again.
  expect((await worker('/claim')).json()).toEqual({ job: null });
}, 30_000);

it('allows two model calls per document, replays a repeated reservation and refuses bad input', async () => {
  const tenant = await workspace('Quota per document workspace');
  const { jobId } = await queued(tenant);
  const job = await claim();
  const first = randomUUID();
  expect((await reserve(job, 3000, first)).json()).toEqual({ outcome: 'granted', tokens: 3000 });
  // A retry after a lost answer gets the same answer and is not counted twice; the same ID with other input is refused.
  expect((await reserve(job, 3000, first)).json()).toEqual({ outcome: 'granted', tokens: 3000 });
  const conflict = await reserve(job, 4000, first);
  expect(conflict.statusCode).toBe(409);
  expect(conflict.json()).toMatchObject({ code: 'idempotency_conflict' });
  expect(await reserved(tenant)).toBe(3000);

  for (const tokens of [0, 8001, 2.5]) expect((await reserve(job, tokens)).statusCode).toBe(422);
  const stale = await worker('/' + jobId + '/reserve', { ...lease(job), leaseToken: randomBytes(32).toString('base64url'), operationId: randomUUID(), tokens: 10 });
  expect(stale.statusCode).toBe(409);
  expect(stale.json()).toMatchObject({ code: 'lease_lost' });

  expect((await reserve(job, 8000)).json()).toEqual({ outcome: 'granted', tokens: 8000 });
  // A third call for the same document is over the limit of two, whatever the workspace has left.
  expect((await reserve(job, 1)).json()).toEqual({ outcome: 'quota_blocked', tokens: 0 });
  expect(await state(jobId)).toEqual({ state: 'quota_blocked', leased: false });
  expect(await reserved(tenant)).toBe(11_000);
  // The block replays as a block.
  const { rows: [blocked] } = await fixture.query('SELECT operation_id FROM model_reservations WHERE job_id=$1 AND NOT granted', [jobId]);
  expect((await reserve(job, 1, blocked.operation_id)).json()).toEqual({ outcome: 'quota_blocked', tokens: 0 });
}, 30_000);

it('blocks every model call when no limit is configured', async () => {
  const closed = await createApp(settings, new LocalSourceStore(root), workerSecret(workerToken));
  await closed.init();
  try {
    const tenant = await workspace('Quota unset workspace');
    const { jobId } = await queued(tenant);
    const job = await claim(closed);
    expect((await reserve(job, 1, randomUUID(), closed)).json()).toEqual({ outcome: 'quota_blocked', tokens: 0 });
    expect(await state(jobId)).toEqual({ state: 'quota_blocked', leased: false });
    expect(await reserved(tenant)).toBe(0);
  } finally {
    await closed.close();
  }
}, 30_000);

it('keeps quota records away from the application and removes them with the workspace', async () => {
  const tenant = await workspace('Quota purge workspace');
  await queued(tenant);
  const job = await claim();
  expect((await reserve(job, 500)).json()).toEqual({ outcome: 'granted', tokens: 500 });

  const direct = new pg.Client({ connectionString: settings.databaseUrl });
  await direct.connect();
  try {
    for (const table of ['model_reservations', 'quota_windows']) {
      await expect(direct.query('SELECT * FROM ' + table)).rejects.toMatchObject({ code: '42501' });
    }
  } finally {
    await direct.end();
  }

  await fixture.query('UPDATE organizations SET deletion_requested_at = now() WHERE id=$1', [tenant]);
  await fixture.query('INSERT INTO workspace_deletions(tenant_id, requested_at) VALUES ($1, now())', [tenant]);
  await fixture.query('SELECT guard.purge_workspace($1)', [tenant]);
  for (const table of ['model_reservations', 'quota_windows', 'jobs']) {
    expect((await fixture.query('SELECT count(*)::int AS n FROM ' + table + ' WHERE tenant_id=$1', [tenant])).rows[0].n, table).toBe(0);
  }
}, 30_000);
