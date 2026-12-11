import { generateKeyPairSync } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, afterEach, expect, it, vi } from 'vitest';
import { productCreate, supplierCreate, draftInput } from '../../packages/contracts/src/manual-review.ts';
import { workspaceInput } from '../../packages/contracts/src/tenancy.ts';
import { openapi } from '../../packages/contracts/src/documents.ts';
import { createApp } from '../../services/api/src/app';
import { TenantAccess, settingsFromEnv } from '../../services/api/src/tenancy/access';

const { publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const secret = 'SENTINEL-private-value';
const databaseUrl = 'postgresql://profitguard_app:' + secret + '@127.0.0.1:1/profitguard';
const settings = { databaseUrl, issuer: 'urn:test', audience: 'authenticated', jwks: { keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'test', alg: 'ES256' }] } };
const identity = { issuer: 'urn:test', subject: secret, verifiedEmail: secret + '@example.test' };
let app: Awaited<ReturnType<typeof createApp>>;
let lines: string[];

beforeAll(async () => { app = await createApp(settings); await app.listen(0, '127.0.0.1'); });
afterAll(async () => { await app?.close(); });
beforeEach(() => {
  lines = [];
  vi.spyOn(console, 'error').mockImplementation((...parts: unknown[]) => { lines.push(parts.join(' ')); });
});
afterEach(() => { vi.restoreAllMocks(); });

function problem(response: { statusCode: number; headers: Record<string, unknown>; body: string }, status: number, code: string) {
  expect(response.statusCode).toBe(status);
  expect(response.headers['content-type']).toContain('application/problem+json');
  expect(response.headers['cache-control']).toBe('private, no-store');
  const body = JSON.parse(response.body);
  expect(body).toEqual({ type: 'about:blank', title: code.replaceAll('_', ' '), status, code,
    traceId: expect.stringMatching(/^[0-9a-f-]{36}$/), retryable: status === 503 });
  return body as { traceId: string };
}
const json = { 'content-type': 'application/json' };
const raw = (path: string) => new Promise<{ statusCode: number; headers: Record<string, unknown>; body: string }>((resolve, reject) => {
  const { port } = app.getHttpServer().address() as AddressInfo;
  httpRequest({ host: '127.0.0.1', port, path }, response => {
    let body = '';
    response.setEncoding('utf8').on('data', part => { body += part; })
      .on('end', () => resolve({ statusCode: response.statusCode!, headers: response.headers, body }));
  }).on('error', reject).end();
});

it.each([
  ['malformed JSON', { method: 'POST', url: '/api/v1/tenants', headers: json, payload: '{"name":"' + secret }, 400, 'malformed_request'],
  ['prototype keys', { method: 'POST', url: '/api/v1/tenants', headers: json, payload: '{"__proto__":{"x":1}}' }, 400, 'malformed_request'],
  ['unknown route', { method: 'GET', url: '/api/v1/' + secret }, 404, 'not_found'],
  ['oversized body', { method: 'POST', url: '/api/v1/tenants', headers: json, payload: JSON.stringify({ name: secret.padEnd(70_000, 'x') }) }, 413, 'request_too_large'],
  ['unsupported type', { method: 'POST', url: '/api/v1/tenants', headers: { 'content-type': 'application/xml' }, payload: '<x/>' }, 415, 'unsupported_media_type'],
] as const)('answers %s with a problem document that repeats no input', async (_name, request, status, code) => {
  const response = await app.inject(request as Parameters<typeof app.inject>[0]);
  problem(response, status, code);
  expect(response.body).not.toContain(secret);
  expect(lines).toEqual([]);
});

it('answers an undecodable path with a problem document that repeats no input', async () => {
  const response = await raw('/api/v1/tenants/%zz' + secret);
  problem(response, 400, 'malformed_request');
  expect(response.body).not.toContain(secret);
});

it('keeps liveness independent of the database and reports readiness from it', async () => {
  expect((await app.inject({ method: 'GET', url: '/api/v1/health' })).json()).toEqual({ status: 'ok' });
  const response = await app.inject({ method: 'GET', url: '/api/v1/health/ready' });
  const { traceId } = problem(response, 503, 'database_unavailable');
  expect(lines).toHaveLength(1);
  expect(JSON.parse(lines[0]!)).toEqual({ level: 'error', time: expect.any(String), event: 'request_failed', traceId, status: 503,
    code: 'database_unavailable', method: 'GET', route: '/api/v1/health/ready',
    error: 'PrismaClientKnownRequestError', reason: 'P1001' });
  expect(lines[0]).not.toContain(secret);
});

it('runs one readiness check and writes one line for a burst of anonymous probes', async () => {
  const access = app.get<TenantAccess>((await import('../../services/api/src/tenancy/access')).TENANCY);
  const check = vi.spyOn(access, 'checkDatabase');
  await new Promise(resolve => setTimeout(resolve, 1100));
  const probes = await Promise.all(Array.from({ length: 20 }, () => app.inject({ method: 'GET', url: '/api/v1/health/ready' })));
  expect(probes.map(probe => probe.statusCode)).toEqual(Array(20).fill(503));
  expect(check).toHaveBeenCalledTimes(1);
  expect(lines).toHaveLength(1);
});

it('is not ready when no database is configured', async () => {
  const demo = await createApp();
  await demo.init();
  try { problem(await demo.inject({ method: 'GET', url: '/api/v1/health/ready' }), 503, 'database_unavailable'); }
  finally { await demo.close(); }
});

it('turns an unreachable database into a retryable failure that keeps its cause out of the response', async () => {
  const access = new TenantAccess(settings);
  try {
    const error = await access.transact(identity, null, async () => 1).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ status: 503, cause: { code: 'P1001' } });
    expect(JSON.stringify((error as { getResponse(): unknown }).getResponse())).not.toContain(secret);
  } finally { await access.onModuleDestroy(); }
});

it('names an incomplete configuration without repeating its values', () => {
  expect(() => settingsFromEnv({ DATABASE_URL: secret })).toThrow(expect.objectContaining({ code: 'incomplete_tenant_configuration' }));
});

it('rejects text the database cannot store and keeps ordinary international text', () => {
  const workspace = { name: 'Kitchen', timezone: 'Asia/Colombo', currency: 'LKR' };
  for (const bad of ['a\u0000b', 'a\u0007b', 'a\ud800b', 'a\udfff']) {
    expect(workspaceInput.safeParse({ ...workspace, name: bad }).success).toBe(false);
    expect(workspaceInput.safeParse({ ...workspace, timezone: bad }).success).toBe(false);
    expect(supplierCreate.safeParse({ name: bad }).success).toBe(false);
    expect(productCreate.safeParse({ name: bad, baseUnit: 'g' }).success).toBe(false);
    expect(draftInput.shape.invoiceNumber.safeParse(bad).success).toBe(false);
  }
  for (const good of ['Café 😀', 'ශ්‍රී ලංකා', '北京']) {
    expect(workspaceInput.safeParse({ ...workspace, name: good }).success).toBe(true);
    expect(supplierCreate.safeParse({ name: good }).success).toBe(true);
    expect(draftInput.shape.invoiceNumber.safeParse(good).success).toBe(true);
  }
});

it('documents readiness and the transport errors', () => {
  expect(Object.keys(openapi.paths['/api/v1/health/ready'].get.responses)).toEqual(['200', '503']);
  expect(Object.keys(openapi.paths['/api/v1/tenants'].post.responses)).toEqual(expect.arrayContaining(['400', '413', '415', '500', '503']));
  expect(Object.keys(openapi.paths['/api/v1/tenants/{tenantId}/documents'].post.responses)).toEqual(expect.arrayContaining(['400', '413', '415', '500']));
});
