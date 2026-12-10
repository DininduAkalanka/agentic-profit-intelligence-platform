import { afterAll, beforeAll, expect, it } from 'vitest';
import { createApp } from '../../services/api/src/app';

import { healthSchema } from '../../packages/contracts/src/schemas.ts';

let app: Awaited<ReturnType<typeof createApp>>;

beforeAll(async () => {
  app = await createApp();
  await app.init();
});

afterAll(async () => { await app?.close(); });

it('serves only process liveness via Fastify', async () => {
  expect(app.getHttpAdapter().getType()).toBe('fastify');
  const response = await app.inject({ method: 'GET', url: '/api/v1/health' });
  expect(response.statusCode).toBe(200);
  expect(response.json()).toEqual({ status: 'ok' });
  expect(healthSchema.parse(response.json())).toEqual({ status: 'ok' });
});

it('requires a session for manual entry and rejects global document access', async () => {
  const response = await app.inject({ method: 'GET', url: '/api/v1/documents' });
  expect(response.statusCode).toBe(404);
  const manual = await app.inject({ method: 'POST', url: '/api/v1/tenants/00000000-0000-4000-8000-000000000001/documents', payload: { mode: 'manual' } });
  expect(manual.statusCode).toBe(401);
  expect(manual.json().code).toBe('session_required');
});
