import { afterAll, beforeAll, expect, it } from 'vitest';
import { createApp } from '../../services/api/src/app';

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
});

it('exposes no tenant or document endpoint in the scaffold', async () => {
  const response = await app.inject({ method: 'GET', url: '/api/v1/documents' });
  expect(response.statusCode).toBe(404);
});
